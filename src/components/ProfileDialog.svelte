<script lang="ts">
  import { onDestroy, tick, untrack } from "svelte";
  import { open as openFile } from "@tauri-apps/plugin-dialog";
  import {
    api,
    PROFILE_COLORS,
    SERIAL_DATA_BITS,
    SERIAL_DEFAULTS,
    SERIAL_FLOW_CONTROLS,
    SERIAL_PARITIES,
    SERIAL_STOP_BITS,
    splitTags,
    TAG_MAX,
    TAGS_MAX,
    profileInput,
    type AuthMethod,
    type ExpectRule,
    type ForwardKind,
    type Identity,
    type Profile,
    type ProfileColor,
    type Protocol,
    type ProxyKind,
    type SerialFlowControl,
    type SerialParity,
    type TotpCode,
  } from "../lib/api";
  import { app, COLOR_CLASS, dropLockedEditor, keepEditorForm, loadProfiles, openProfile, profileTarget } from "../lib/app.svelte";
  import { creds, identityOf, inherited, inheritsLogin, usesLogin } from "../lib/credentials.svelte";
  import { brokerState, effectiveBrokerDefault, readStoredJitAsk } from "../lib/broker.svelte";
  import { parsePort } from "./fm/util";
  import { isRtl, t } from "../lib/i18n.svelte";
  import { safeDecode } from "../lib/protocols";
  import { onWindows, isMac, settings } from "../lib/settings.svelte";
  import { copyText, errorText, toast } from "../lib/toast.svelte";
  import { clearClipboardLater } from "../lib/clipboard.svelte";
  import { decodeRdpFile, parseRdpFile, serializeRdpFile } from "../lib/rdpFile";
  import { record } from "../lib/history.svelte";
  import GroupPicker from "./GroupPicker.svelte";
  import Icon from "./Icon.svelte";
  import IdentityDialog from "./IdentityDialog.svelte";
  import KeygenPanel, { newKeygenForm } from "./KeygenPanel.svelte";
  import Modal from "./Modal.svelte";
  import PasswordInput from "./security/PasswordInput.svelte";

  let {
    profile,
    draft,
    onsaved,
    onclose,
  }: {
    profile: Profile | null;
    /** Prefill for a new session (e.g. quick connect) */
    draft?: Partial<Profile>;
    onsaved?: (p: Profile) => void;
    onclose: () => void;
  } = $props();

  const init = untrack(() => profile);
  const src = untrack(() => profile ?? draft);
  const initialLine = src?.telnet?.rfc2217 ?? src?.serial;
  let open = $state(true);
  let busy = $state(false);
  let tried = $state(false);

  /** Tunnel row in the form: ports are kept as text while editing */
  interface TunnelRow {
    id: string;
    kind: ForwardKind;
    bindHost: string;
    bindPort: string;
    destHost: string;
    destPort: string;
  }
  /** Jump host choice that skips the group's; never saved as an id */
  const NO_JUMP = "-";
  const DEFAULT_PORT: Record<Protocol, number> = {
    ssh: 22,
    ftp: 21,
    ftps: 990,
    ftpes: 21,
    telnet: 23,
    serial: 1,
    s3: 443,
    webdav: 80,
    webdavs: 443,
    vnc: 5900,
    rdp: 3389,
  };
  const STANDARD_PORTS = new Set([22, 21, 990, 23, 1, 80, 443, 5900, 3389]);

  const PROTOCOLS_TERMINAL: { value: Protocol; key: string }[] = [
    { value: "ssh", key: "profile.protocolSsh" },
    { value: "telnet", key: "profile.protocolTelnet" },
    { value: "serial", key: "sidebar.serialPort" },
  ];
  const PROTOCOLS_FILES: { value: Protocol; key: string }[] = [
    { value: "ftp", key: "profile.protocolFtp" },
    { value: "ftps", key: "profile.protocolFtps" },
    { value: "ftpes", key: "profile.protocolFtpes" },
    { value: "s3", key: "profile.protocolS3" },
    { value: "webdav", key: "profile.protocolWebDav" },
    { value: "webdavs", key: "profile.protocolWebDavs" },
  ];
  const PROTOCOLS_DESKTOP: { value: Protocol; key: string }[] = [
    { value: "vnc", key: "profile.protocolVnc" },
    { value: "rdp", key: "profile.protocolRdp" },
  ];

  const RDP_PRESET_RESOLUTIONS = ["1280x720", "1600x900", "1920x1080", "2560x1440", "3840x2160"] as const;
  type RdpResolution = "auto" | (typeof RDP_PRESET_RESOLUTIONS)[number] | "custom";
  const RDP_SCALE_FACTORS = [100, 125, 150, 175, 200] as const;
  const RDP_KEYBOARD_LAYOUTS: { value: number; key?: string; label?: string }[] = [
    { value: 0, key: "profile.rdpLayoutAuto" },
    { value: 0x041f, label: "Türkçe Q" },
    { value: 0x0001041f, label: "Türkçe F" },
    { value: 0x0409, label: "English US" },
    { value: 0x0407, label: "Deutsch" },
    { value: 0x040c, label: "Français" },
    { value: 0x040a, label: "Español" },
    { value: 0x0419, label: "Русский" },
  ];

  function deriveRdpResolution(w?: number | null, h?: number | null): RdpResolution {
    if (!w || !h || w <= 0 || h <= 0) return "auto";
    const key = `${w}x${h}`;
    return (RDP_PRESET_RESOLUTIONS as readonly string[]).includes(key) ? (key as RdpResolution) : "custom";
  }

  function snapScaleFactor(n?: number | null): number {
    if (!n || !Number.isFinite(n)) return 100;
    let best: number = RDP_SCALE_FACTORS[0];
    let bestDiff = Math.abs(n - best);
    for (const s of RDP_SCALE_FACTORS) {
      const diff = Math.abs(n - s);
      if (diff < bestDiff) {
        best = s;
        bestDiff = diff;
      }
    }
    return best;
  }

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
    /** "" = own login (or the group's identity) */
    identityId: src?.identityId ?? "",
    proxyKind: (src?.proxy?.kind ?? "") as ProxyKind | "",
    proxyHost: src?.proxy?.host ?? "",
    proxyPort: (src?.proxy?.port ?? null) as number | null,
    proxyUsername: src?.proxy?.username ?? "",
    proxyCommand: src?.proxyCommand ?? "",
    /** "" = no jump host */
    jump: src?.jumpProfileId ?? (src?.noJump ? NO_JUMP : ""),
    /** "" = no color */
    color: (src?.color ?? "") as ProfileColor | "",
    favorite: src?.favorite ?? false,
    startupCommand: src?.startupCommand ?? "",
    forwardAgent: src?.forwardAgent ?? false,
    forwardX11: src?.forwardX11 ?? false,
    forwardX11Trusted: src?.forwardX11Trusted ?? false,
    // type="number" binding yields number | null; keeping it as text would crash .trim()
    keepaliveSecs: (src?.keepaliveSecs ?? null) as number | null,
    sftpLanes: src?.sftpLanes ?? 1,
    maxTransfers: (src?.maxTransfers ?? null) as number | null,
    aiAccess: (src?.aiAccess ?? "") as "" | "off" | "read-only" | "ask" | "session",
    aiNotes: src?.aiNotes ?? "",
    conservativeSftp: src?.conservativeSftp ?? false,
    compression: src?.compression ?? false,
    ftpActive: src?.ftpActive ?? false,
    ftpLatin1: src?.ftpLatin1 ?? false,
    autoLog: src?.autoLog ?? false,
    followCwd: src?.followCwd ?? false,
    rfc2217: !!src?.telnet?.rfc2217,
    telnetType: src?.telnet?.ttype ?? "",
    // An older import kept it as the login name, which Telnet does not send
    telnetUser: src?.telnet?.user || (src?.protocol === "telnet" ? src.username : "") || "",
    serialBaud: initialLine?.baud ?? 115200,
    serialDataBits: initialLine?.dataBits ?? SERIAL_DEFAULTS.dataBits,
    serialParity: (initialLine?.parity ?? SERIAL_DEFAULTS.parity) as SerialParity,
    serialStopBits: initialLine?.stopBits ?? SERIAL_DEFAULTS.stopBits,
    serialFlowControl: (initialLine?.flowControl ?? SERIAL_DEFAULTS.flowControl) as SerialFlowControl,
    s3Endpoint: src?.s3?.endpoint ?? (src?.protocol === "s3" ? (src.host ?? "") : ""),
    awsProfile: src?.s3?.credentialsProfile ?? "",
    s3Region: src?.s3?.region ?? "us-east-1",
    s3Bucket: src?.s3?.bucket ?? "",
    s3PathStyle: src?.s3?.pathStyle ?? false,
    webdavPath: src?.webdavPath ?? "",
    rdpDomain: src?.rdpDomain ?? "",
    rdpEngine: (src?.rdpEngine ?? "embedded") as "embedded" | "freerdp",
    rdpResolution: deriveRdpResolution(src?.rdpWidth, src?.rdpHeight),
    rdpWidth: src?.rdpWidth != null ? String(src.rdpWidth) : "",
    rdpHeight: src?.rdpHeight != null ? String(src.rdpHeight) : "",
    rdpScaleFactor: snapScaleFactor(src?.rdpScaleFactor),
    rdpQuality: (src?.rdpQuality ?? "balanced") as "lan" | "balanced" | "low",
    rdpSecurity: (src?.rdpSecurity ?? "auto") as "auto" | "nla" | "tls",
    rdpLegacyTls: src?.rdpLegacyTls ?? false,
    rdpGateway: src?.rdpGateway ?? "",
    rdpPrinters: src?.rdpPrinters ?? false,
    rdpSmartcards: src?.rdpSmartcards ?? false,
    rdpAdminSession: src?.rdpAdminSession ?? false,
    rdpStartProgram: src?.rdpStartProgram ?? "",
    rdpLoadBalanceInfo: src?.rdpLoadBalanceInfo ?? "",
    rdpKeyboardLayout: src?.rdpKeyboardLayout ?? 0,
    rdpClipboard: src?.rdpClipboard ?? true,
    rdpAudio: src?.rdpAudio ?? true,
    rdpMicrophone: src?.rdpMicrophone ?? false,
    rdpSharedFolder: src?.rdpSharedFolder ?? "",
    rdpAutoReconnect: src?.rdpAutoReconnect ?? false,
    rdpMultiMonitor: src?.rdpMultiMonitor ?? false,
    rdpViewOnly: src?.rdpViewOnly ?? false,
    vncTls: src?.vncTls ?? false,
    wolMac: src?.wolMac ?? "",
    expectRules: (src?.expectRules ?? []).map((r): ExpectRule => ({ pattern: r.pattern, send: r.send, once: r.once })),
    tags: [...(src?.tags ?? [])],
    notes: src?.notes ?? "",
    tunnels: (src?.tunnels ?? []).map(
      (x): TunnelRow => ({
        id: crypto.randomUUID(),
        kind: x.kind,
        bindHost: x.bindHost,
        bindPort: String(x.bindPort),
        destHost: x.destHost ?? "",
        destPort: x.destPort == null ? "" : String(x.destPort),
      }),
    ),
  });
  // A form kept through a vault lock is this dialog's own earlier state (keepEditorForm below)
  const kept = untrack(() => app.editor?.form) as ({ id: string } & ReturnType<typeof form>) | undefined;
  let f = $state(kept ?? { id: init?.id ?? "", ...untrack(form) });
  let destroyed = false;
  // Closed by a lock: hand the unsaved form over so it reopens after unlock (the secret field is not kept)
  onDestroy(() => {
    destroyed = true;
    if (app.vault === "locked") keepEditorForm($state.snapshot(f));
  });
  // From the form, not the profile: a form kept through a lock may have advanced fields filled in
  let moreOpen = $state(
    untrack(
      () =>
        !!(
          f.color ||
          f.favorite ||
          f.startupCommand ||
          f.tunnels.length ||
          f.forwardAgent ||
          f.forwardX11 ||
          f.keepaliveSecs != null ||
          f.maxTransfers != null ||
          f.sftpLanes > 1 ||
          f.aiAccess ||
          f.aiNotes ||
          f.conservativeSftp ||
          f.compression ||
          f.ftpActive ||
          f.ftpLatin1 ||
          f.autoLog ||
          f.followCwd ||
          f.expectRules.length > 0 ||
          f.proxyKind ||
          f.proxyCommand
        ),
    ),
  );
  let rdpAdvancedOpen = $state(
    untrack(
      () =>
        f.rdpLegacyTls ||
        !!f.rdpGateway.trim() ||
        f.rdpAdminSession ||
        !!f.rdpStartProgram.trim() ||
        !!f.rdpLoadBalanceInfo.trim(),
    ),
  );
  let rdpSettingsOpen = $state(
    untrack(
      () =>
        f.rdpEngine !== "embedded" ||
        f.rdpResolution !== "auto" ||
        f.rdpScaleFactor !== 100 ||
        f.rdpQuality !== "balanced" ||
        f.rdpSecurity !== "auto" ||
        f.rdpLegacyTls ||
        !!f.rdpGateway.trim() ||
        f.rdpPrinters ||
        f.rdpSmartcards ||
        f.rdpAdminSession ||
        !!f.rdpStartProgram.trim() ||
        !!f.rdpLoadBalanceInfo.trim() ||
        f.rdpKeyboardLayout !== 0 ||
        !f.rdpClipboard ||
        !f.rdpAudio ||
        f.rdpMicrophone ||
        !!f.rdpSharedFolder.trim() ||
        f.rdpAutoReconnect ||
        f.rdpMultiMonitor ||
        f.rdpViewOnly ||
        f.vncTls ||
        !!f.wolMac.trim(),
    ),
  );
  let rdpFileInput = $state<HTMLInputElement>();
  let hasSecret = $state(init?.hasSecret ?? false);
  /** Like profiles::secret_use: the back end drops a saved password when the protocol or SSH login method changes */
  const secretUse = (protocol: Protocol, auth: AuthMethod) =>
    protocol === "ssh" ? `ssh-${auth}` : protocol.startsWith("ftp") ? "ftp" : protocol.startsWith("webdav") ? "webdav" : protocol;
  const secretDrops = $derived.by(() => {
    const old = f.id ? app.profiles.find((p) => p.id === f.id) : undefined;
    return !!old && secretUse(old.protocol ?? "ssh", old.auth) !== secretUse(f.protocol, f.protocol === "ssh" && !groupIdentity ? f.auth : "password");
  });
  let saveSecret = $state(false);
  let secret = $state("");
  // Like `secret`: never part of the form kept through a lock; empty = keep the saved one
  let hasProxySecret = $state(init?.hasProxySecret ?? false);
  let proxySecret = $state("");
  /** Deleted on Save, like every other change in the form */
  let clearProxySecret = $state(false);
  let confirmDiscard = $state(false);
  let confirmClearSecret = $state(false);
  // TOTP: the saved secret is never shown; an entered value sets or replaces it on save
  let hasTotp = $state(init?.hasTotp ?? false);
  let totpSecret = $state("");
  let confirmClearTotp = $state(false);
  let totp = $state<TotpCode | null>(null);
  // Vault-embedded encrypted SSH private key: raw key never leaves Rust; paste/import writes it into vault.xaxa
  let hasEmbeddedKey = $state(init?.hasEmbeddedKey ?? false);
  let embeddedKeyPem = $state("");
  let embeddedKeyImportPath = $state("");
  let pasteKeyOpen = $state(false);
  let confirmClearEmbeddedKey = $state(false);

  const snapshotForm = (v: ReturnType<typeof form>): string =>
    JSON.stringify({ ...v, tunnels: v.tunnels.map(({ id: _, ...row }) => row) });

  const initialSnapshot = untrack(() => snapshotForm(form()));

  const isSsh = $derived(f.protocol === "ssh");
  const isFtp = $derived(f.protocol === "ftp" || f.protocol === "ftps" || f.protocol === "ftpes");
  const isS3 = $derived(f.protocol === "s3");
  const isWebDav = $derived(f.protocol === "webdav" || f.protocol === "webdavs");
  const isFileProto = $derived(isFtp || isS3 || isWebDav);
  const isSerial = $derived(f.protocol === "serial");
  const isVnc = $derived(f.protocol === "vnc");
  const isRdp = $derived(f.protocol === "rdp");
  let embeddedEngine = $state("");
  let nativeAvailable = $state(false);
  const needsEmbedded = $derived(f.rdpViewOnly || !!f.rdpKeyboardLayout);
  const usesIron = $derived(embeddedEngine === "IronRDP" && (needsEmbedded || f.rdpEngine === "embedded" || !nativeAvailable));
  $effect(() => {
    if (!isRdp) return;
    void api.rdpEmbeddedEngine().then((name) => (embeddedEngine = name)).catch(() => {});
    void api.rdpNativeAvailable().then((path) => (nativeAvailable = !!path)).catch(() => {});
  });
  const isDesktop = $derived(isVnc || isRdp);
  // ---- Login from a saved identity: linked to this session, or the group's (with an empty username) ----
  const linked = $derived(usesLogin(f.protocol) && f.identityId ? creds.identities.find((i) => i.id === f.identityId) : undefined);
  const groupIdentity = $derived(linked ? undefined : identityOf({ protocol: f.protocol, identityId: null, username: f.username, group: f.group }));
  const loginFrom = $derived(linked ?? groupIdentity);
  /** What an empty username inherits from the group */
  const inheritedUser = $derived(inheritsLogin(f.protocol) ? (identityOf({ protocol: f.protocol, identityId: null, username: "", group: f.group })?.username ?? inherited(f.group, "username")) : undefined);
  const inheritedJump = $derived.by(() => {
    const id = inherited(f.group, "jumpProfileId");
    return id && id !== f.id ? app.profiles.find((p) => p.id === id) : undefined;
  });
  const inheritedKeepalive = $derived(inherited(f.group, "keepaliveSecs"));
  /** Identity being edited or created in IdentityDialog */
  let identityEditor = $state<Identity | null>(null);

  /** Links the identity (or unlinks with ""); its login is copied into the form, so an unlink keeps it */
  function link(id: string): void {
    f.identityId = id;
    const i = creds.identities.find((x) => x.id === id);
    if (!i) return;
    f.username = i.username;
    if (isSsh) {
      f.auth = i.auth;
      f.keyPath = i.keyPath ?? "";
      f.certPath = i.certPath ?? "";
    }
  }

  const canSaveSecret = $derived(
    !loginFrom && ((isFileProto && !(isS3 && f.awsProfile.trim())) || isDesktop || (isSsh && f.auth !== "agent")),
  );
  // A proxy password needs a proxy username (HTTP Basic / RFC 1929)
  const hasProxyUser = $derived(isSsh && !!f.proxyKind && !!f.proxyUsername.trim());

  const dirty = $derived.by(() => {
    const { id: _, ...rest } = f;
    return (
      snapshotForm(rest) !== initialSnapshot ||
      (canSaveSecret && saveSecret && secret.length > 0) ||
      (isSsh && totpSecret.length > 0) ||
      (hasProxyUser && proxySecret.length > 0) ||
      clearProxySecret ||
      (isSsh && f.auth === "key" && (embeddedKeyPem.trim().length > 0 || embeddedKeyImportPath.length > 0))
    );
  });

  // Live code of the saved secret, refreshed every second (seconds left counts down)
  $effect(() => {
    if (!isSsh || !hasTotp || !f.id) {
      totp = null;
      return;
    }
    const id = f.id;
    let stopped = false;
    const refresh = () =>
      api.totpCode(id).then(
        (c) => {
          if (!stopped) totp = c;
        },
        () => {
          if (!stopped) totp = null;
        },
      );
    void refresh();
    const timer = setInterval(refresh, 1000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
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

  let keygen = $state(newKeygenForm());

  // An edit after the warning re-arms it
  $effect(() => {
    void [snapshotForm(f), saveSecret, secret, proxySecret, clearProxySecret, totpSecret, embeddedKeyPem, embeddedKeyImportPath];
    confirmDiscard = false;
  });

  const isPublicKey = $derived(f.auth === "key" && /\.pub$/i.test(f.keyPath.trim()));

  /** Top reusable SSH identities derived from existing saved profiles (username + auth + key/cert) */
  interface IdentityPreset {
    key: string;
    username: string;
    auth: AuthMethod;
    keyPath: string;
    certPath: string;
    label: string;
    count: number;
  }
  const identityPresets = $derived.by<IdentityPreset[]>(() => {
    if (profile || !isSsh) return [];
    const map = new Map<string, IdentityPreset>();
    for (const p of app.profiles) {
      if ((p.protocol ?? "ssh") !== "ssh" || !p.username.trim()) continue;
      const kp = p.auth === "key" ? (p.keyPath ?? "").trim() : "";
      const cp = p.auth === "key" ? (p.certPath ?? "").trim() : "";
      const key = `${p.username}|${p.auth}|${kp}|${cp}`;
      const existing = map.get(key);
      if (existing) {
        existing.count++;
      } else {
        const keyName = kp ? kp.split(/[\\/]/).pop() || kp : "";
        const suffix = p.auth === "key" && keyName ? keyName : p.auth;
        map.set(key, {
          key,
          username: p.username,
          auth: p.auth,
          keyPath: kp,
          certPath: cp,
          label: `${p.username} · ${suffix}`,
          count: 1,
        });
      }
    }
    return [...map.values()].sort((a, b) => b.count - a.count).slice(0, 5);
  });

  function applyIdentity(preset: IdentityPreset): void {
    f.username = preset.username;
    f.auth = preset.auth;
    f.keyPath = preset.keyPath;
    f.certPath = preset.certPath;
  }

  const AUTHS: { value: AuthMethod; key: string }[] = [
    { value: "password", key: "profile.authPassword" },
    { value: "key", key: "profile.authKey" },
    { value: "agent", key: "profile.authAgent" },
  ];

  // Multi-hop (ProxyJump): profiles that would create a cycle are filtered out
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
  // ---- Tags: chips; Enter or comma adds the typed tag, Backspace in the empty field removes the last one ----
  let tagDraft = $state("");
  const hasTag = (tag: string) => f.tags.some((x) => x.toLowerCase() === tag.toLowerCase());
  const tagSuggestions = $derived(
    [...new Set(app.profiles.flatMap((p) => p.tags ?? []))].filter((x) => !hasTag(x)).sort((a, b) => a.localeCompare(b)),
  );
  const tagError = $derived.by(() => {
    const parts = splitTags(tagDraft);
    if (parts.some((x) => x.length > TAG_MAX)) return t("profile.tagTooLong", { max: TAG_MAX });
    if (f.tags.length + parts.filter((x) => !hasTag(x)).length > TAGS_MAX) return t("profile.tagsTooMany", { max: TAGS_MAX });
    return "";
  });

  /** Moves the typed tags into the list; with `keepLast`, the text after the last comma stays in the field */
  function commitTags(keepLast = false): void {
    if (tagError) return;
    const parts = tagDraft.split(",");
    const rest = keepLast ? (parts.pop() ?? "") : "";
    for (const tag of splitTags(parts.join(","))) if (!hasTag(tag)) f.tags.push(tag);
    tagDraft = rest;
  }

  function onTagKeydown(e: KeyboardEvent): void {
    if (e.isComposing) return;
    if (e.key === "Enter" || e.key === ",") {
      if (e.key === "Enter" && !tagDraft.trim()) return; // an empty field: Enter submits the form
      e.preventDefault();
      commitTags();
    } else if (e.key === "Backspace" && !tagDraft && f.tags.length) {
      e.preventDefault();
      f.tags.pop();
    }
  }

  const secretLabel = $derived(
    t(isS3 ? "profile.s3SecretKey" : isSsh && f.auth === "key" ? "profile.passphrase" : "profile.password"),
  );

  const WOL_MAC_RE = /^(?:([0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}|[0-9a-fA-F]{12})$/;

  // Same rules as the backend; the final check is still server-side
  const errors = $derived({
    rdpGateway: isRdp && f.rdpGateway.trim() && f.jump && f.jump !== NO_JUMP ? t("err.rdp.gatewayJump") : "",
    name: !f.name.trim() ? t("profile.nameRequired") : f.name.trim().length > 100 ? t("profile.nameTooLong", { max: 100 }) : "",
    host: isS3
      ? !f.s3Endpoint.trim()
        ? t("profile.hostRequired")
        : /\s/.test(f.s3Endpoint.trim())
          ? t("profile.hostSpaces")
          : ""
      : !f.host.trim()
        ? t("profile.hostRequired")
        : /\s/.test(f.host.trim())
          ? t("profile.hostSpaces")
          : "",
    port: isS3 || isSerial || (Number.isInteger(f.port) && f.port! >= 1 && f.port! <= 65535) ? "" : t("profile.portRange"),
    username: isSsh && !f.username.trim() && !inheritedUser ? t("profile.usernameRequired") : "",
    keyPath:
      isSsh && !loginFrom && f.auth === "key" && !f.keyPath.trim() && !hasEmbeddedKey && !embeddedKeyPem.trim() && !embeddedKeyImportPath
        ? t("profile.keyFileRequired")
        : "",
    secret:
      canSaveSecret && saveSecret && !secret
        ? t("profile.secretRequired")
        : "",
    proxyHost:
      isSsh && f.proxyKind
        ? !f.proxyHost.trim()
          ? t("profile.hostRequired")
          : /\s/.test(f.proxyHost.trim())
            ? t("profile.hostSpaces")
            : ""
        : "",
    proxySecret:
      hasProxyUser && new TextEncoder().encode(proxySecret).length > 255 ? t("err.profile.proxyPassword") : "",
    proxyPort:
      isSsh && f.proxyKind
        ? Number.isInteger(f.proxyPort) && f.proxyPort! >= 1 && f.proxyPort! <= 65535
          ? ""
          : t("profile.portRange")
        : "",
    proxyCommand:
      isSsh && f.proxyCommand.trim() && (f.proxyCommand.trim().length > 512 || /[\0\r\n]/.test(f.proxyCommand))
        ? t("err.profile.proxyCommand")
        : "",
    keepaliveSecs:
      !isSsh ||
      f.keepaliveSecs == null ||
      f.keepaliveSecs === 0 ||
      (Number.isInteger(f.keepaliveSecs) && f.keepaliveSecs >= 5 && f.keepaliveSecs <= 3600)
        ? ""
        : t("profile.keepaliveRange"),
    maxTransfers:
      (isSsh || isFileProto) && f.maxTransfers != null && !(Number.isInteger(f.maxTransfers) && f.maxTransfers >= 1 && f.maxTransfers <= 10)
        ? t("profile.maxTransfersRange")
        : "",
    startupCommand: isSsh && f.startupCommand.trim().length > 500 ? t("profile.startupTooLong", { max: 500 }) : "",
    tunnels: isSsh && f.tunnels.some(tunnelInvalid) ? t("profile.tunnelInvalid") : "",
    tags: tagError,
    rdpWidth:
      isRdp && f.rdpResolution === "custom"
        ? (() => {
            const w = Number(f.rdpWidth.trim());
            return f.rdpWidth.trim() && Number.isInteger(w) && w >= 200 && w <= 8192
              ? ""
              : t("profile.rdpWidthRange");
          })()
        : "",
    rdpHeight:
      isRdp && f.rdpResolution === "custom"
        ? (() => {
            const h = Number(f.rdpHeight.trim());
            return f.rdpHeight.trim() && Number.isInteger(h) && h >= 200 && h <= 8192
              ? ""
              : t("profile.rdpHeightRange");
          })()
        : "",
    wolMac:
      isDesktop && f.wolMac.trim() && !WOL_MAC_RE.test(f.wolMac.trim())
        ? t("profile.wolMacInvalid")
        : "",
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

  /** The second half of a double click on X or Dismiss does not answer the question the first half asked */
  function guardDoubleClick(e: MouseEvent): void {
    if (confirmDiscard && e.detail > 1) e.stopImmediatePropagation();
  }

  function onKeydown(e: KeyboardEvent): void {
    if (!open || busy || identityEditor || e.isComposing) return;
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
        title: t("profile.chooseCert"),
        multiple: false,
        directory: false,
      });
      if (typeof path === "string") f.certPath = path;
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  async function browseRdpShare(): Promise<void> {
    try {
      const path = await openFile({
        title: t("profile.rdpSharedFolder"),
        multiple: false,
        directory: true,
      });
      if (typeof path === "string") f.rdpSharedFolder = path;
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  function resolvedRdpDimensions(): { width: number; height: number } | null {
    if (f.rdpResolution === "auto") return null;
    if (f.rdpResolution === "custom") {
      const w = Math.trunc(Number(f.rdpWidth));
      const h = Math.trunc(Number(f.rdpHeight));
      if (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0) return { width: w, height: h };
      return null;
    }
    const [wStr, hStr] = f.rdpResolution.split("x");
    const width = Number(wStr);
    const height = Number(hStr);
    return Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0 ? { width, height } : null;
  }

  async function onRdpFileSelected(e: Event): Promise<void> {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    try {
      const bytes = typeof file.arrayBuffer === "function" ? await file.arrayBuffer() : await new Response(file).arrayBuffer();
      const parsed = parseRdpFile(decodeRdpFile(bytes));
      if (!parsed) {
        toast(t("profile.importRdpInvalid"), "error");
        return;
      }
      f.host = parsed.host;
      f.port = parsed.port;
      if (parsed.username !== undefined) f.username = parsed.username;
      if (parsed.domain !== undefined) f.rdpDomain = parsed.domain;
      if (parsed.width !== undefined && parsed.height !== undefined) {
        f.rdpResolution = deriveRdpResolution(parsed.width, parsed.height);
        f.rdpWidth = String(parsed.width);
        f.rdpHeight = String(parsed.height);
      }
      if (parsed.scaleFactor !== undefined) f.rdpScaleFactor = snapScaleFactor(parsed.scaleFactor);
      if (parsed.quality !== undefined) f.rdpQuality = parsed.quality;
      if (parsed.security !== undefined) f.rdpSecurity = parsed.security;
      if (parsed.clipboard !== undefined) f.rdpClipboard = parsed.clipboard;
      if (parsed.multiMonitor !== undefined) f.rdpMultiMonitor = parsed.multiMonitor;
      if (parsed.gateway !== undefined) f.rdpGateway = parsed.gateway;
      if (parsed.printers !== undefined) f.rdpPrinters = parsed.printers;
      if (parsed.smartcards !== undefined) f.rdpSmartcards = parsed.smartcards;
      if (parsed.adminSession !== undefined) f.rdpAdminSession = parsed.adminSession;
      if (parsed.startProgram !== undefined) f.rdpStartProgram = parsed.startProgram;
      if (parsed.loadBalanceInfo !== undefined) f.rdpLoadBalanceInfo = parsed.loadBalanceInfo;
      if (parsed.audio !== undefined) f.rdpAudio = parsed.audio;
      if (parsed.microphone !== undefined) f.rdpMicrophone = parsed.microphone;
      if (
        (parsed.width !== undefined && parsed.height !== undefined) ||
        parsed.scaleFactor !== undefined ||
        parsed.quality !== undefined ||
        parsed.security !== undefined ||
        parsed.clipboard === false ||
        parsed.multiMonitor ||
        parsed.gateway ||
        parsed.printers ||
        parsed.smartcards ||
        parsed.adminSession ||
        parsed.startProgram ||
        parsed.loadBalanceInfo ||
        parsed.audio === false ||
        parsed.microphone
      ) {
        rdpSettingsOpen = true;
      }
      if (parsed.gateway || parsed.adminSession || parsed.startProgram || parsed.loadBalanceInfo) rdpAdvancedOpen = true;
      toast(t("profile.importRdpLoaded"), "success");
      // A downloaded .rdp file can run a program or reach local devices: make that visible before saving.
      if (parsed.startProgram || parsed.printers || parsed.smartcards || parsed.microphone || parsed.adminSession || parsed.gateway) {
        toast(t("profile.importRdpReview"), "info");
      }
    } catch {
      toast(t("profile.importRdpInvalid"), "error");
    }
  }

  function exportRdp(): void {
    const host = f.host.trim();
    if (!host) return;
    const dims = resolvedRdpDimensions();
    const scale = Number(f.rdpScaleFactor);
    const content = serializeRdpFile({
      host,
      port: f.port ?? 3389,
      username: f.username.trim() || undefined,
      domain: f.rdpDomain.trim() || null,
      width: dims?.width ?? null,
      height: dims?.height ?? null,
      scaleFactor: scale !== 100 ? scale : null,
      quality: f.rdpQuality,
      security: f.rdpSecurity,
      clipboard: f.rdpClipboard,
      multiMonitor: f.rdpMultiMonitor,
      gateway: f.rdpGateway,
      printers: f.rdpPrinters,
      smartcards: f.rdpSmartcards,
      adminSession: f.rdpAdminSession,
      startProgram: f.rdpStartProgram,
      loadBalanceInfo: f.rdpLoadBalanceInfo,
      audio: f.rdpAudio,
      microphone: f.rdpMicrophone,
    });
    const safeName =
      (f.name.trim() || host)
        .replace(/[^a-zA-Z0-9._-]+/g, "_")
        .replace(/^_+|_+$/g, "") || "connection";
    const blob = new Blob([content], { type: "application/x-rdp" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${safeName}.rdp`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    toast(t("desktop.exportedRdp"), "success");
  }

  async function sendWol(): Promise<void> {
    const mac = f.wolMac.trim();
    if (!mac) return;
    try {
      await api.wolWake(mac);
      toast(t("desktop.wakeSent"), "success");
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
    commitTags(); // a typed but not yet added tag is saved too
    if (
      errors.proxyHost ||
      errors.proxyPort ||
      errors.proxySecret ||
      errors.proxyCommand ||
      errors.keepaliveSecs ||
      errors.maxTransfers ||
      errors.startupCommand ||
      errors.tunnels
    ) {
      moreOpen = true; // do not leave the error inside a collapsed section
    }
    if (errors.rdpWidth || errors.rdpHeight || errors.wolMac || errors.rdpGateway) {
      rdpSettingsOpen = true;
    }
    if (errors.rdpGateway) rdpAdvancedOpen = true;
    if (Object.values(errors).some(Boolean)) {
      await tick();
      document.querySelector<HTMLElement>('#profile-form [aria-invalid="true"]')?.focus();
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
      const old = f.id ? app.profiles.find((p) => p.id === f.id) : undefined;
      const pendingPem = isSsh && f.auth === "key" && embeddedKeyPem.trim() ? embeddedKeyPem.trim() : null;
      const pendingImportPath = !pendingPem && isSsh && f.auth === "key" && embeddedKeyImportPath ? embeddedKeyImportPath : null;
      const s3EndpointTrim = f.s3Endpoint.trim();
      let s3Host = f.host.trim();
      let s3Port = 443;
      if (isS3 && s3EndpointTrim) {
        try {
          const parsed = new URL(/^https?:\/\//i.test(s3EndpointTrim) ? s3EndpointTrim : `https://${s3EndpointTrim}`);
          s3Host = parsed.hostname || s3EndpointTrim;
          s3Port = parsed.port ? Number(parsed.port) : parsed.protocol === "http:" ? 80 : 443;
        } catch {
          s3Host = s3EndpointTrim.replace(/^https?:\/\//i, "").split("/")[0] || s3EndpointTrim;
        }
      }
      const line = {
        baud: Math.min(4294967295, Math.max(1, Math.trunc(Number(f.serialBaud) || 115200))),
        dataBits: f.serialDataBits,
        parity: f.serialParity,
        stopBits: f.serialStopBits,
        flowControl: f.serialFlowControl,
      };
      const saved = await api.profileSave(
        {
          id: f.id,
          name: f.name.trim(),
          group: f.group.trim() || null,
          protocol: f.protocol,
          host: isS3 ? s3Host : f.host.trim(),
          port: isSerial ? 1 : isS3 ? s3Port : f.port!,
          username: f.protocol === "telnet" || isSerial || isVnc ? "" : f.username.trim(),
          // A login from the group's identity leaves the session's own method unused
          auth: isSsh && !groupIdentity ? f.auth : "password",
          keyPath: isSsh && !groupIdentity && f.auth === "key" ? f.keyPath.trim() || (pendingImportPath ?? null) : null,
          certPath: isSsh && !groupIdentity && f.auth === "key" ? f.certPath.trim() || null : null,
          ...(linked ? { identityId: linked.id } : {}),
          ...((isSsh || isFileProto) && f.maxTransfers ? { maxTransfers: f.maxTransfers } : {}),
          ...(isSsh && f.aiAccess ? { aiAccess: f.aiAccess } : {}),
          ...(isSsh &&
          f.aiAccess !== "off" &&
          ((f.aiAccess || effectiveBrokerDefault()) !== "off" || (brokerState.status?.jitAsk ?? readStoredJitAsk())) &&
          f.aiNotes.trim()
            ? { aiNotes: f.aiNotes.trim().slice(0, 500) }
            : {}),
          ...(f.protocol === "telnet" && (f.telnetType.trim() || f.telnetUser.trim() || f.rfc2217)
            ? { telnet: {
                ttype: f.telnetType.trim(), user: f.telnetUser.trim(),
                ...(f.rfc2217 ? { rfc2217: line } : {}),
              } } : {}),
          ...(isSerial ? { serial: { ...line, ...(src?.serial?.view ? { view: src.serial.view } : {}) } } : {}),
          ...(isS3
            ? {
                s3: {
                  // The back end needs the scheme; the form reads an address without one as HTTPS
                  endpoint: /^https?:\/\//i.test(s3EndpointTrim) ? s3EndpointTrim : `https://${s3EndpointTrim}`,
                  ...(f.awsProfile.trim() ? { credentialsProfile: f.awsProfile.trim() } : {}),
                  region: f.s3Region.trim() || "us-east-1",
                  bucket: f.s3Bucket.trim() || null,
                  pathStyle: f.s3PathStyle,
                },
              }
            : {}),
          // A copied address is percent-encoded; an unchanged path is decoded already
          ...(isWebDav && f.webdavPath.trim()
            ? { webdavPath: f.webdavPath === src?.webdavPath ? f.webdavPath : safeDecode(f.webdavPath.trim()) }
            : {}),
          ...(isRdp && f.rdpDomain.trim() ? { rdpDomain: f.rdpDomain.trim() } : {}),
          ...(() => {
            if (!isDesktop) return {};
            const common = {
              ...(f.rdpAutoReconnect ? { rdpAutoReconnect: true } : {}),
              ...(f.rdpViewOnly ? { rdpViewOnly: true } : {}),
              ...(f.wolMac.trim() ? { wolMac: f.wolMac.trim() } : {}),
            };
            if (!isRdp) return f.vncTls ? { ...common, vncTls: true } : common;
            const dims = resolvedRdpDimensions();
            const scale = Number(f.rdpScaleFactor);
            const layout = Number(f.rdpKeyboardLayout);
            return {
              ...common,
              ...(f.rdpEngine !== "embedded" ? { rdpEngine: f.rdpEngine } : {}),
              ...(dims ? { rdpWidth: dims.width, rdpHeight: dims.height } : {}),
              ...(scale !== 100 ? { rdpScaleFactor: scale } : {}),
              ...(f.rdpQuality !== "balanced" ? { rdpQuality: f.rdpQuality } : {}),
              ...(f.rdpSecurity !== "auto" ? { rdpSecurity: f.rdpSecurity } : {}),
              ...(f.rdpLegacyTls ? { rdpLegacyTls: true } : {}),
              ...(f.rdpGateway.trim() ? { rdpGateway: f.rdpGateway.trim() } : {}),
              ...(f.rdpPrinters ? { rdpPrinters: true } : {}),
              ...(f.rdpSmartcards ? { rdpSmartcards: true } : {}),
              ...(f.rdpAdminSession ? { rdpAdminSession: true } : {}),
              ...(f.rdpStartProgram.trim() ? { rdpStartProgram: f.rdpStartProgram.trim() } : {}),
              ...(f.rdpLoadBalanceInfo.trim() ? { rdpLoadBalanceInfo: f.rdpLoadBalanceInfo.trim() } : {}),
              rdpClipboard: f.rdpClipboard,
              ...(layout !== 0 ? { rdpKeyboardLayout: layout } : {}),
              ...(f.rdpMultiMonitor ? { rdpMultiMonitor: true } : {}),
              ...(f.rdpAudio === false ? { rdpAudio: false } : {}),
              ...(f.rdpMicrophone ? { rdpMicrophone: true } : {}),
              ...(f.rdpSharedFolder.trim() ? { rdpSharedFolder: f.rdpSharedFolder.trim() } : {}),
            };
          })(),
          ...(!isFileProto && !isDesktop && f.expectRules.some((r) => r.pattern.trim())
            ? {
                expectRules: f.expectRules
                  .filter((r) => r.pattern.trim())
                  .slice(0, 10)
                  .map((r) => ({ pattern: r.pattern.trim(), send: r.send, once: r.once })),
              }
            : {}),
          proxy,
          ...(isSsh && f.proxyCommand.trim() ? { proxyCommand: f.proxyCommand.trim() } : {}),
          jumpProfileId: (isSsh || isDesktop) && f.jump !== NO_JUMP ? f.jump || null : null,
          ...((isSsh || isDesktop) && f.jump === NO_JUMP ? { noJump: true } : {}),
          color: f.color || null,
          favorite: f.favorite,
          startupCommand: isSsh ? f.startupCommand.trim() || null : null,
          forwardAgent: isSsh ? f.forwardAgent : false,
          forwardX11: isSsh ? f.forwardX11 : false,
          forwardX11Trusted: isSsh && f.forwardX11 ? f.forwardX11Trusted : false,
          keepaliveSecs: isSsh ? f.keepaliveSecs : null,
          ...(isSsh && !f.conservativeSftp && f.sftpLanes > 1 ? { sftpLanes: f.sftpLanes } : {}),
          ...(isSsh && f.conservativeSftp ? { conservativeSftp: true } : {}),
          compression: isSsh ? f.compression : false,
          ftpActive: isFtp && f.ftpActive,
          ...(isFtp && f.ftpLatin1 ? { ftpLatin1: true } : {}),
          autoLog: !isFileProto && !isDesktop && f.autoLog,
          followCwd: isSsh && f.followCwd,
          tags: f.tags,
          notes: f.notes.trimEnd(),
          tunnels: isSsh
            ? f.tunnels.map((r) => ({
                kind: r.kind,
                bindHost: r.bindHost.trim(),
                bindPort: parsePort(r.bindPort)!,
                destHost: r.kind === "dynamic" ? null : r.destHost.trim(),
                destPort: r.kind === "dynamic" ? null : parsePort(r.destPort),
              }))
            : [],
        },
        pendingPem,
      );
      f.id = saved.id; // if saving the secret fails, a retry must not create a duplicate
      if (pendingPem) {
        hasEmbeddedKey = true;
        embeddedKeyPem = "";
        pasteKeyOpen = false;
      } else if (pendingImportPath) {
        await api.secretImportSshKeyFile(saved.id, pendingImportPath);
        hasEmbeddedKey = true;
        embeddedKeyImportPath = "";
        // If the user imported into the vault without keeping a local key path, clear the temporary path
        if (!f.keyPath.trim()) {
          await api.profileSave({ ...profileInput(saved), keyPath: null });
        }
      }
      const target = `${saved.username ? `${saved.username}@` : ""}${saved.host}:${saved.port}`;
      if (old) record("profile.edit", saved.name, { target, restore: { kind: "profileEdit", before: profileInput(old) } });
      else record("profile.create", saved.name, { target });
      // A lock closed the dialog mid-save: the profile is saved, it must not reopen after unlock as an unsaved form
      if (destroyed) dropLockedEditor();
      if (saveSecret && secret && canSaveSecret) await api.secretSet(saved.id, secret);
      if (proxySecret && hasProxyUser) await api.proxySecretSet(saved.id, proxySecret);
      else if (clearProxySecret) {
        await api.proxySecretClear(saved.id);
        toast(t("profile.proxySecretCleared"), "success");
      }
      clearProxySecret = false;
      secret = "";
      proxySecret = "";
      if (isSsh && totpSecret.trim()) await api.totpSet(saved.id, totpSecret);
      else if (!isSsh && hasTotp) await api.totpClear(saved.id); // only SSH uses it
      totpSecret = "";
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
      // The profile itself may be saved already (then only its secret or key failed): the lists must show it
      if (f.id && app.vault !== "locked") await loadProfiles();
    } finally {
      busy = false;
    }
  }

  function save(e: SubmitEvent): void {
    e.preventDefault();
    void doSave(false);
  }

  async function clearTotp(): Promise<void> {
    try {
      await api.totpClear(f.id);
      hasTotp = false;
      confirmClearTotp = false;
      toast(t("profile.totpCleared"), "success");
      await loadProfiles();
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  async function importKeyToVault(): Promise<void> {
    try {
      const picked = await openFile({ multiple: false, directory: false, title: t("profile.importKeyToVault") });
      if (typeof picked !== "string" || !picked) return;
      // Stored on Save: Dismiss must leave a saved key as it was
      embeddedKeyImportPath = picked;
      embeddedKeyPem = "";
      pasteKeyOpen = false;
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  async function clearEmbeddedKey(): Promise<void> {
    try {
      await api.secretDeleteSshKey(f.id);
      hasEmbeddedKey = false;
      confirmClearEmbeddedKey = false;
      toast(t("profile.embeddedKeyCleared"), "success");
      await loadProfiles();
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  /** Not kept in the clipboard history; cleared from the clipboard after 30 s if it is still there */
  async function copyTotp(): Promise<void> {
    const code = totp?.code;
    if (code && (await copyText(code, t("profile.totpCopied")))) clearClipboardLater(code);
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

<svelte:window onkeydown={onKeydown} onclickcapture={guardDoubleClick} />

<Modal
  bind:open
  title={init ? t("profile.editTitle") : t("profile.newTitle", { protocol: f.protocol.toUpperCase() })}
  width="max-w-lg"
  onBeforeClose={handleBeforeClose}
  onclose={() => {
    secret = "";
    totpSecret = "";
    proxySecret = "";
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
        {t("profile.unsavedChanges")}
      </span>
      <div class="flex shrink-0 gap-1.5">
        <button type="button" class="btn btn-sm" onclick={() => (confirmDiscard = false)}>
          {t("profile.keepEditing")}
        </button>
        <button type="button" class="btn btn-danger btn-sm" onclick={() => (open = false)}>
          {t("profile.discard")}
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
      {#if err("name")}<p id="pf-name-err" class="field-error" role="alert">{err("name")}</p>{/if}
    </div>
    <div class="col-span-3">
      <label class="label" for="pf-group">{t("profile.group")}</label>
      <GroupPicker id="pf-group" bind:value={f.group} placeholder={t("profile.optional")} />
    </div>
    <div class="col-span-6">
      <label class="label" for="pf-protocol">{t("profile.protocol")}</label>
      <select
        id="pf-protocol"
        class="field"
        value={f.protocol}
        onchange={(e) => onProtocolChange(e.currentTarget.value as Protocol)}
      >
        <optgroup label={t("profile.groupTerminal")}>
          {#each PROTOCOLS_TERMINAL as p (p.value)}
            <option value={p.value}>{t(p.key)}</option>
          {/each}
        </optgroup>
        <optgroup label={t("profile.groupFiles")}>
          {#each PROTOCOLS_FILES as p (p.value)}
            <option value={p.value}>{t(p.key)}</option>
          {/each}
        </optgroup>
        <optgroup label={t("profile.groupDesktop")}>
          {#each PROTOCOLS_DESKTOP as p (p.value)}
            <option value={p.value}>{t(p.key)}</option>
          {/each}
        </optgroup>
      </select>
      {#if f.protocol === "ftp" || f.protocol === "telnet" || f.protocol === "webdav" || (isVnc && !f.jump && !f.vncTls)}
        <p class="mt-1 flex items-center gap-1.5 text-xs text-warning" role="status">
          <Icon name="alert" size={13} class="shrink-0" />
          <span>{t("profile.unencryptedWarning")}</span>
        </p>
      {/if}
    </div>
    {#if isS3}
      <div class="col-span-6">
        <label class="label" for="pf-s3-endpoint">{t("profile.s3Endpoint")}</label>
        <input
          id="pf-s3-endpoint"
          class="field font-mono"
          dir="ltr"
          bind:value={f.s3Endpoint}
          placeholder="https://s3.us-east-1.amazonaws.com"
          spellcheck="false"
          aria-invalid={!!err("host")}
          aria-describedby={err("host") ? "pf-host-err" : undefined}
        />
        {#if err("host")}<p id="pf-host-err" class="field-error" role="alert">{err("host")}</p>{/if}
      </div>
      <div class="col-span-3">
        <label class="label" for="pf-aws-profile">{t("profile.awsProfile")}</label>
        <input id="pf-aws-profile" class="field font-mono" dir="ltr" bind:value={f.awsProfile} maxlength="128" placeholder={t("profile.optional")} spellcheck="false" />
      </div>
      <div class="col-span-3">
        <label class="label" for="pf-s3-region">{t("profile.s3Region")}</label>
        <input id="pf-s3-region" class="field font-mono" dir="ltr" bind:value={f.s3Region} placeholder="us-east-1" spellcheck="false" />
      </div>
      <div class="col-span-3">
        <label class="label" for="pf-s3-bucket">{t("profile.s3Bucket")}</label>
        <input id="pf-s3-bucket" class="field font-mono" dir="ltr" bind:value={f.s3Bucket} placeholder={t("profile.optional")} spellcheck="false" />
      </div>
      <div class="col-span-6">
        <label class="check">
          <input id="pf-s3-path-style" type="checkbox" bind:checked={f.s3PathStyle} />
          {t("profile.s3PathStyle")}
        </label>
      </div>
    {:else}
      <div class="col-span-4">
        <label class="label" for="pf-host">{t(isSerial ? "sidebar.serialDevice" : "profile.host")}</label>
        <input
          id="pf-host"
          class="field font-mono"
          dir="ltr"
          bind:value={f.host}
          placeholder={isSerial ? "/dev/ttyUSB0 / COM3" : t("profile.hostPlaceholder")}
          spellcheck="false"
          aria-invalid={!!err("host")}
          aria-describedby={err("host") ? "pf-host-err" : undefined}
        />
        {#if err("host")}<p id="pf-host-err" class="field-error" role="alert">{err("host")}</p>{/if}
      </div>
      {#if f.protocol === "telnet"}
        <div class="col-span-2">
          <label class="label" for="pf-ttype">TTYPE</label>
          <input id="pf-ttype" class="field" dir="ltr" maxlength="40" placeholder="xterm-256color" bind:value={f.telnetType} />
        </div>
        <div class="col-span-2">
          <label class="label" for="pf-env-user">{t("profile.username")} (NEW-ENVIRON USER)</label>
          <input id="pf-env-user" class="field" maxlength="64" autocomplete="off" bind:value={f.telnetUser} />
        </div>
        <label class="check col-span-6"><input type="checkbox" bind:checked={f.rfc2217} /> RFC 2217</label>
      {/if}
      {#if isSerial || (f.protocol === "telnet" && f.rfc2217)}
        <div class="col-span-2">
          <label class="label" for="pf-baud">{t("sidebar.serialBaud")}</label>
          <input id="pf-baud" class="field font-mono" dir="ltr" type="number" min="1" max="4294967295" list="pf-bauds" bind:value={f.serialBaud} />
          <datalist id="pf-bauds">
            {#each [9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600, 1000000, 1500000, 2000000, 3000000] as b (b)}<option value={b}></option>{/each}
          </datalist>
        </div>
        <div class="col-span-6 grid grid-cols-2 gap-2">
          <div>
            <label class="label" for="pf-s-bits">{t("sidebar.serialDataBits")}</label>
            <select id="pf-s-bits" class="field" bind:value={f.serialDataBits}>
              {#each SERIAL_DATA_BITS as b (b)}<option value={b}>{b}</option>{/each}
            </select>
          </div>
          <div>
            <label class="label" for="pf-s-parity">{t("sidebar.serialParity")}</label>
            <select id="pf-s-parity" class="field" bind:value={f.serialParity}>
              {#each SERIAL_PARITIES.filter((p) => !isMac() || (p !== "mark" && p !== "space")) as p (p)}<option value={p}>{t(`sidebar.serialParity_${p}`)}</option>{/each}
            </select>
          </div>
          <div>
            <label class="label" for="pf-s-stop">{t("sidebar.serialStopBits")}</label>
            <select id="pf-s-stop" class="field" bind:value={f.serialStopBits}>
              {#each SERIAL_STOP_BITS as s (s)}<option value={s}>{s}</option>{/each}
            </select>
          </div>
          <div>
            <label class="label" for="pf-s-flow">{t("sidebar.serialFlow")}</label>
            <select id="pf-s-flow" class="field" bind:value={f.serialFlowControl}>
              {#each SERIAL_FLOW_CONTROLS as fc (fc)}<option value={fc}>{t(`sidebar.serialFlow_${fc}`)}</option>{/each}
            </select>
          </div>
        </div>
      {/if}
      {#if !isSerial}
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
          {#if err("port")}<p id="pf-port-err" class="field-error" role="alert">{err("port")}</p>{/if}
        </div>
      {/if}
      {#if isWebDav}
        <div class="col-span-6">
          <label class="label" for="pf-webdav-path">{t("profile.webdavPath")}</label>
          <input
            id="pf-webdav-path"
            class="field font-mono"
            dir="ltr"
            bind:value={f.webdavPath}
            placeholder="/remote.php/dav/files/user"
            spellcheck="false"
          />
        </div>
      {/if}
    {/if}
    {#if f.protocol !== "telnet" && !isSerial && !isVnc}
      {#if identityPresets.length > 0 && !linked}
        <div class="col-span-6 flex flex-wrap items-center gap-1.5">
          <Icon name="key" size={12} class="shrink-0 text-muted" />
          {#each identityPresets as preset (preset.key)}
            <button
              type="button"
              class="btn btn-xs max-w-full font-mono text-[11px]"
              title={preset.label}
              onclick={() => applyIdentity(preset)}
            >
              <span class="truncate">{preset.label}</span>
            </button>
          {/each}
        </div>
      {/if}
      {#if usesLogin(f.protocol)}
        <div class="col-span-6">
          <label class="label" for="pf-identity">{t("profile.identity")}</label>
          <div class="flex gap-2">
            <select
              id="pf-identity"
              class="field"
              value={f.identityId}
              onchange={(e) => link(e.currentTarget.value)}
              aria-describedby="pf-identity-help"
            >
              <option value="">{groupIdentity ? t("profile.identityFromGroup", { name: groupIdentity.name }) : t("profile.identityNone")}</option>
              {#each creds.identities as i (i.id)}
                <option value={i.id}>{i.name} ({i.username})</option>
              {/each}
            </select>
            {#if linked}
              <button type="button" class="btn shrink-0" onclick={() => (identityEditor = linked ?? null)}>
                <Icon name="pencil" size={14} />{t("profile.identityEdit")}
              </button>
              <button type="button" class="btn shrink-0" onclick={() => link("")}>{t("profile.identityUnlink")}</button>
            {:else}
              <button
                type="button"
                class="btn shrink-0"
                onclick={() =>
                  (identityEditor = {
                    id: "",
                    name: f.username.trim(),
                    username: f.username.trim(),
                    auth: isSsh ? f.auth : "password",
                    keyPath: isSsh && f.auth === "key" ? f.keyPath.trim() : null,
                    certPath: isSsh && f.auth === "key" ? f.certPath.trim() : null,
                  })}
              >
                <Icon name="plus" size={14} />{t("profile.identityNew")}
              </button>
            {/if}
          </div>
          <p id="pf-identity-help" class="help">{t(loginFrom ? "profile.identityLinkedHelp" : "profile.identityHelp")}</p>
        </div>
      {/if}
      <div class="col-span-6">
        <label class="label" for="pf-user">{t(isS3 ? "profile.s3AccessKey" : "profile.username")}</label>
        <input
          id="pf-user"
          disabled={(isS3 && !!f.awsProfile.trim()) || !!linked}
          class="field font-mono"
          dir="ltr"
          bind:value={f.username}
          placeholder={isFtp ? t("profile.anonymousPlaceholder") : inheritedUser}
          spellcheck="false"
          autocomplete="off"
          aria-invalid={!!err("username")}
          aria-describedby={err("username") ? "pf-user-err" : undefined}
        />
        {#if err("username")}<p id="pf-user-err" class="field-error" role="alert">{err("username")}</p>{/if}
      </div>
    {/if}

    {#if isRdp}
      <div class="col-span-6">
        <div class="mb-1 flex items-center justify-between gap-2">
          <label class="label mb-0" for="pf-rdp-domain">{t("profile.rdpDomain")}</label>
          <div class="flex items-center gap-1">
            <input
              bind:this={rdpFileInput}
              type="file"
              accept=".rdp"
              class="hidden"
              aria-hidden="true"
              tabindex="-1"
              onchange={onRdpFileSelected}
            />
            <button type="button" class="btn btn-ghost btn-xs" onclick={() => rdpFileInput?.click()}>
              <Icon name="import" size={12} />{t("profile.importRdp")}
            </button>
            <button type="button" class="btn btn-ghost btn-xs" disabled={!f.host.trim()} onclick={exportRdp}>
              <Icon name="download" size={12} />{t("profile.exportRdp")}
            </button>
          </div>
        </div>
        <input
          id="pf-rdp-domain"
          class="field font-mono"
          dir="ltr"
          bind:value={f.rdpDomain}
          placeholder={t("profile.rdpDomainPlaceholder")}
          spellcheck="false"
          autocomplete="off"
        />
      </div>
    {/if}

    {#if isDesktop}
      <details class="col-span-6 rounded-lg border border-line" bind:open={rdpSettingsOpen}>
        <summary class="flex cursor-pointer items-center gap-1.5 px-3 py-2 text-sm font-medium text-fg-2 select-none">
          <Icon name="sliders" size={14} class="text-muted" />
          <span>{t(isRdp ? "profile.rdpSettings" : "profile.groupDesktop")}</span>
        </summary>
        <div class="space-y-3 border-t border-line p-3">
          {#if isRdp && usesIron}
            <p id="pf-iron-limits" class="text-xs text-muted">{t("desktop.ironLimits")}</p>
          {/if}
          {#if isRdp}
            <div class="grid grid-cols-2 gap-3">
              <div>
                <label class="label" for="pf-rdp-res">{t("profile.rdpResolution")}</label>
                <select id="pf-rdp-res" class="field" bind:value={f.rdpResolution}>
                  <option value="auto">{t("profile.rdpResAuto")}</option>
                  {#each RDP_PRESET_RESOLUTIONS as res (res)}
                    <option value={res}>{res.replace("x", " × ")}</option>
                  {/each}
                  <option value="custom">{t("desktop.resolutionCustom")}</option>
                </select>
              </div>
              <div>
                <label class="label" for="pf-rdp-dpi">{t("profile.rdpDpi")}</label>
                <select id="pf-rdp-dpi" class="field" bind:value={f.rdpScaleFactor}>
                  {#each RDP_SCALE_FACTORS as scale (scale)}
                    <option value={scale}>{scale}%</option>
                  {/each}
                </select>
              </div>
            </div>
            {#if f.rdpResolution === "custom"}
              <div class="grid grid-cols-2 gap-3">
                <div>
                  <label class="label" for="pf-rdp-w">{t("desktop.width")}</label>
                  <input
                    id="pf-rdp-w"
                    class="field font-mono text-xs"
                    dir="ltr"
                    inputmode="numeric"
                    placeholder="1920"
                    bind:value={f.rdpWidth}
                    aria-invalid={!!err("rdpWidth")}
                    aria-describedby={err("rdpWidth") ? "pf-rdp-w-err" : undefined}
                  />
                  {#if err("rdpWidth")}<p id="pf-rdp-w-err" class="field-error" role="alert">{err("rdpWidth")}</p>{/if}
                </div>
                <div>
                  <label class="label" for="pf-rdp-h">{t("desktop.height")}</label>
                  <input
                    id="pf-rdp-h"
                    class="field font-mono text-xs"
                    dir="ltr"
                    inputmode="numeric"
                    placeholder="1080"
                    bind:value={f.rdpHeight}
                    aria-invalid={!!err("rdpHeight")}
                    aria-describedby={err("rdpHeight") ? "pf-rdp-h-err" : undefined}
                  />
                  {#if err("rdpHeight")}<p id="pf-rdp-h-err" class="field-error" role="alert">{err("rdpHeight")}</p>{/if}
                </div>
              </div>
            {/if}
            <div>
              <label class="label" for="pf-rdp-engine">{t("profile.rdpEngine")}</label>
              <select id="pf-rdp-engine" class="field" bind:value={f.rdpEngine}>
                <option value="embedded">{embeddedEngine || t("profile.rdpEngineEmbedded")}</option>
                <option value="freerdp" disabled={needsEmbedded || !nativeAvailable}>FreeRDP 3 ↗</option>
              </select>
              {#if f.rdpEngine === "freerdp" && (needsEmbedded || !nativeAvailable)}
                <p class="text-xs text-muted" role="status">{t("desktop.embeddedFallback")} {embeddedEngine}</p>
              {/if}
            </div>
            <div class="grid grid-cols-2 gap-3">
              <div>
                <label class="label" for="pf-rdp-quality">{t("profile.rdpQuality")}</label>
                <select id="pf-rdp-quality" class="field" bind:value={f.rdpQuality}>
                  <option value="lan">{t("profile.rdpQualityLan")}</option>
                  <option value="balanced">{t("profile.rdpQualityBalanced")}</option>
                  <option value="low">{t("profile.rdpQualityLow")}</option>
                </select>
              </div>
              <div>
                <label class="label" for="pf-rdp-layout">{t("profile.rdpKeyboardLayout")}</label>
                <select id="pf-rdp-layout" class="field" bind:value={f.rdpKeyboardLayout}>
                  {#each RDP_KEYBOARD_LAYOUTS as layout (layout.value)}
                    <option value={layout.value}>{layout.key ? t(layout.key) : layout.label}</option>
                  {/each}
                </select>
              </div>
            </div>
            <div class="grid grid-cols-2 gap-3">
              <div>
                <label class="label" for="pf-rdp-security">{t("profile.rdpSecurity")}</label>
                <select id="pf-rdp-security" class="field" bind:value={f.rdpSecurity}>
                  <option value="auto">{t("profile.rdpSecurityAuto")}</option>
                  <option value="nla">{t("profile.rdpSecurityNla")}</option>
                  <option value="tls">{t("profile.rdpSecurityTls")}</option>
                </select>
              </div>
            </div>
            <details class="rounded-lg border border-line" bind:open={rdpAdvancedOpen}>
              <summary class="cursor-pointer px-3 py-2 text-sm font-medium text-fg-2 select-none">{t("profile.moreOptions")}</summary>
              <div class="space-y-3 border-t border-line p-3">
                <div>
                  <label class="check">
                    <input
                      type="checkbox"
                      disabled={usesIron}
                      aria-describedby={usesIron ? "pf-rdp-legacy-tls-help pf-iron-limits" : "pf-rdp-legacy-tls-help"}
                      bind:checked={f.rdpLegacyTls}
                    />
                    {t("profile.rdpLegacyTls")}
                  </label>
                  <p id="pf-rdp-legacy-tls-help" class="help">{t("profile.rdpLegacyTlsHelp")}</p>
                </div>
                <div>
                  <label class="label" for="pf-rdp-gateway">{t("profile.rdpGateway")}</label>
                  <input
                    id="pf-rdp-gateway"
                    class="field font-mono text-xs"
                    dir="ltr"
                    disabled={usesIron && !f.rdpGateway.trim()}
                    aria-describedby={[err("rdpGateway") && "pf-rdp-gateway-err", "pf-rdp-gateway-help", usesIron && "pf-iron-limits"]
                      .filter(Boolean)
                      .join(" ")}
                    aria-invalid={!!err("rdpGateway")}
                    bind:value={f.rdpGateway}
                    placeholder="gateway.example.com"
                    spellcheck="false"
                    autocomplete="off"
                  />
                  {#if err("rdpGateway")}<p id="pf-rdp-gateway-err" class="field-error" role="alert">{err("rdpGateway")}</p>{/if}
                  <p id="pf-rdp-gateway-help" class="help">{t("profile.rdpGatewayHelp")}</p>
                </div>
                <div class="grid grid-cols-2 gap-3">
                  <div>
                    <label class="label" for="pf-rdp-shell">{t("profile.rdpStartProgram")}</label>
                    <input
                      id="pf-rdp-shell"
                      class="field font-mono text-xs"
                      dir="ltr"
                      disabled={usesIron}
                      aria-describedby={usesIron ? "pf-rdp-shell-help pf-iron-limits" : "pf-rdp-shell-help"}
                      bind:value={f.rdpStartProgram}
                      placeholder="notepad.exe"
                      spellcheck="false"
                      autocomplete="off"
                    />
                    <p id="pf-rdp-shell-help" class="help">{t("profile.rdpStartProgramHelp")}</p>
                  </div>
                  <div>
                    <label class="label" for="pf-rdp-lb">{t("profile.rdpLoadBalanceInfo")}</label>
                    <input
                      id="pf-rdp-lb"
                      class="field font-mono text-xs"
                      dir="ltr"
                      disabled={usesIron}
                      aria-describedby={usesIron ? "pf-iron-limits" : undefined}
                      bind:value={f.rdpLoadBalanceInfo}
                      spellcheck="false"
                      autocomplete="off"
                    />
                  </div>
                </div>
                <label class="check">
                  <input
                    type="checkbox"
                    disabled={usesIron}
                    aria-describedby={usesIron ? "pf-iron-limits" : undefined}
                    bind:checked={f.rdpAdminSession}
                  />
                  {t("profile.rdpAdminSession")}
                </label>
              </div>
            </details>
          {/if}
          <div class="grid grid-cols-2 gap-2.5">
            {#if isRdp}
              <label class="check">
                <input type="checkbox" bind:checked={f.rdpClipboard} />
                {t("profile.rdpClipboard")}
              </label>
            {/if}
            <label class="check">
              <input type="checkbox" bind:checked={f.rdpAutoReconnect} />
              {t("profile.rdpAutoReconnect")}
            </label>
            {#if isRdp}
              <label class="check">
                <input type="checkbox" bind:checked={f.rdpMultiMonitor} />
                {t("profile.rdpMultiMonitor")}
              </label>
            {/if}
            {#if isVnc}
              <label class="check">
                <input type="checkbox" bind:checked={f.vncTls} />
                {t("profile.vncTls")}
              </label>
            {/if}
            <label class="check">
              <input type="checkbox" bind:checked={f.rdpViewOnly} />
              {t("profile.rdpViewOnly")}
            </label>
            {#if isRdp}
              <label class="check">
                <input type="checkbox" bind:checked={f.rdpAudio} />
                {t("profile.rdpAudio")}
              </label>
              <label class="check">
                <input
                  type="checkbox"
                  disabled={usesIron}
                  aria-describedby={usesIron ? "pf-iron-limits" : undefined}
                  bind:checked={f.rdpMicrophone}
                />
                {t("profile.rdpMicrophone")}
              </label>
              <label class="check">
                <input
                  type="checkbox"
                  disabled={usesIron}
                  aria-describedby={usesIron ? "pf-iron-limits" : undefined}
                  bind:checked={f.rdpPrinters}
                />
                {t("profile.rdpPrinters")}
              </label>
              <label class="check">
                <input
                  type="checkbox"
                  disabled={usesIron}
                  aria-describedby={usesIron ? "pf-iron-limits" : undefined}
                  bind:checked={f.rdpSmartcards}
                />
                {t("profile.rdpSmartcards")}
              </label>
            {/if}
          </div>
          {#if isRdp}
            <div>
              <label class="label" for="pf-rdp-share">{t("profile.rdpSharedFolder")}</label>
              <div class="flex gap-2">
                <input
                  id="pf-rdp-share"
                  disabled={usesIron}
                  aria-describedby={usesIron ? "pf-iron-limits" : undefined}
                  class="field font-mono text-xs"
                  dir="ltr"
                  bind:value={f.rdpSharedFolder}
                  placeholder={t("profile.rdpSharedFolderPlaceholder")}
                  spellcheck="false"
                  autocomplete="off"
                />
                <button
                  type="button"
                  class="btn btn-sm shrink-0"
                  aria-label={t("profile.browse")}
                  title={t("profile.browse")}
                  disabled={usesIron}
                  onclick={browseRdpShare}
                >
                  <Icon name="folder" size={13} />
                </button>
              </div>
            </div>
          {/if}
          <div>
            <label class="label" for="pf-wol-mac">{t("profile.wolMac")}</label>
            <div class="flex gap-2">
              <input
                id="pf-wol-mac"
                class="field font-mono text-xs"
                dir="ltr"
                bind:value={f.wolMac}
                placeholder={t("profile.wolMacPlaceholder")}
                spellcheck="false"
                autocomplete="off"
                aria-invalid={!!err("wolMac")}
                aria-describedby={err("wolMac") ? "pf-wol-mac-err" : undefined}
              />
              {#if f.wolMac.trim()}
                <button
                  type="button"
                  class="btn btn-sm shrink-0"
                  aria-label={t("desktop.wakeHost")}
                  title={t("desktop.wakeHost")}
                  onclick={sendWol}
                >
                  <Icon name="power" size={13} />
                </button>
              {/if}
            </div>
            {#if err("wolMac")}<p id="pf-wol-mac-err" class="field-error" role="alert">{err("wolMac")}</p>{/if}
          </div>
        </div>
      </details>
    {/if}

    {#if isSsh || isDesktop}
      <div class="col-span-6">
        <label class="label" for="pf-jump">{t("profile.jump")}</label>
        <select id="pf-jump" class="field" bind:value={f.jump} aria-describedby="pf-jump-help">
          <option value="">{inheritedJump ? t("profile.fromGroup", { value: inheritedJump.name }) : t("profile.jumpNone")}</option>
          {#if inheritedJump || f.jump === NO_JUMP}<option value={NO_JUMP}>{t("profile.jumpDirect")}</option>{/if}
          {#each jumpOptions as p (p.id)}
            <option value={p.id}>{p.name} ({profileTarget(p)})</option>
          {/each}
        </select>
        <p id="pf-jump-help" class="help">
          {t("profile.jumpHelp")}
        </p>
      </div>
    {/if}

    {#if isSsh && !loginFrom}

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
            <button type="button" class="btn shrink-0" aria-expanded={keygen.open} onclick={() => (keygen.open = !keygen.open)}>
              <Icon name="key" size={14} />{t("profile.generateKey")}
            </button>
          </div>
          <KeygenPanel bind:form={keygen} onkey={(path) => (f.keyPath = path)} />
          {#if err("keyPath")}<p id="pf-key-err" class="field-error" role="alert">{err("keyPath")}</p>{/if}
          {#if isPublicKey}
            <p class="help flex items-center gap-1.5 text-warn-fg" role="status">
              <Icon name="alert" size={12} class="text-warn-strong" />
              {t("profile.publicKeyWarning")}
            </p>
          {/if}
        </div>
        <div class="col-span-6 space-y-2 rounded-lg border border-line p-3">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="label mb-0">{t("profile.embeddedKeyTitle")}</span>
            <div class="flex flex-wrap gap-1.5">
              <button type="button" class="btn btn-sm" onclick={importKeyToVault}>
                <Icon name="upload" size={12} />{t("profile.importKeyToVault")}
              </button>
              <button type="button" class="btn btn-sm" aria-expanded={pasteKeyOpen} onclick={() => (pasteKeyOpen = !pasteKeyOpen)}>
                <Icon name="key" size={12} />{t("profile.pasteKeyToVault")}
              </button>
            </div>
          </div>
          <p class="help mt-0">{t("profile.embeddedKeyHelp")}</p>
          {#if pasteKeyOpen}
            <textarea
              id="pf-embedded-key"
              class="textarea font-mono text-xs"
              dir="ltr"
              rows="4"
              bind:value={embeddedKeyPem}
              placeholder={t("profile.pasteKeyPlaceholder")}
              spellcheck="false"
              autocomplete="off"
            ></textarea>
          {/if}
          {#if embeddedKeyImportPath || embeddedKeyPem.trim()}
            <div class="flex items-center justify-between gap-2">
              <span class="badge"><Icon name="lock" size={11} />{t("profile.embeddedKeyPending")}</span>
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                onclick={() => {
                  embeddedKeyImportPath = "";
                  embeddedKeyPem = "";
                }}>{t("common.cancel")}</button
              >
            </div>
          {:else if hasEmbeddedKey && f.id}
            {#if confirmClearEmbeddedKey}
              <div class="flex items-center justify-between gap-2">
                <span class="text-xs text-danger">{t("profile.clearEmbeddedKeyConfirm")}</span>
                <div class="flex shrink-0 gap-1.5">
                  <button type="button" class="btn btn-sm" onclick={() => (confirmClearEmbeddedKey = false)}>{t("common.cancel")}</button>
                  <button type="button" class="btn btn-danger btn-sm" onclick={clearEmbeddedKey}>{t("common.delete")}</button>
                </div>
              </div>
            {:else}
              <div class="flex items-center justify-between gap-2">
                <span class="badge"><Icon name="lock" size={11} />{t("profile.hasEmbeddedKey")}</span>
                <button type="button" class="btn btn-danger-ghost btn-sm" onclick={() => (confirmClearEmbeddedKey = true)}>
                  {t("profile.clearEmbeddedKey")}
                </button>
              </div>
            {/if}
          {/if}
        </div>
        <div class="col-span-6">
          <label class="label" for="pf-cert">{t("profile.certPath")}</label>
          <div class="flex gap-2">
            <input
              id="pf-cert"
              class="field font-mono text-xs"
              dir="ltr"
              bind:value={f.certPath}
              placeholder={t("profile.certPathPlaceholder")}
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
          {t(isS3 ? "profile.saveSecretKey" : isSsh && f.auth === "key" ? "profile.savePassphrase" : "profile.savePassword")}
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
              <span class="text-xs text-danger">{t("profile.clearSecretConfirm")}</span>
              <div class="flex shrink-0 gap-1.5">
                <button type="button" class="btn btn-sm" onclick={() => (confirmClearSecret = false)}>{t("common.cancel")}</button>
                <button type="button" class="btn btn-danger btn-sm" onclick={clearSecret}>{t("common.delete")}</button>
              </div>
            </div>
          {:else}
            <div class="flex items-center justify-between gap-2">
              {#if secretDrops && !secret}
                <span class="text-xs text-warning" role="status">{t("profile.secretDrops")}</span>
              {:else}
                <span class="badge"><Icon name="lock" size={11} />{t("profile.hasSecret")}</span>
              {/if}
              <button type="button" class="btn btn-danger-ghost btn-sm" onclick={() => (confirmClearSecret = true)}>
                {t("profile.clearSecret")}
              </button>
            </div>
          {/if}
        {/if}
      </div>
    {/if}

    {#if isSsh}
      <div class="col-span-6 space-y-3 rounded-lg border border-line p-3">
        <PasswordInput
          id="pf-totp"
          label={t("profile.totpSecret")}
          bind:value={totpSecret}
          help={t(hasTotp ? "profile.totpReplaceHelp" : "profile.totpHelp")}
          autocomplete="off"
        />
        {#if hasTotp && f.id}
          {#if confirmClearTotp}
            <div class="flex items-center justify-between gap-2">
              <span class="text-xs text-danger">{t("profile.clearTotpConfirm")}</span>
              <div class="flex shrink-0 gap-1.5">
                <button type="button" class="btn btn-sm" onclick={() => (confirmClearTotp = false)}>{t("common.cancel")}</button>
                <button type="button" class="btn btn-danger btn-sm" onclick={clearTotp}>{t("common.delete")}</button>
              </div>
            </div>
          {:else}
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="badge"><Icon name="lock" size={11} />{t("profile.hasTotp")}</span>
              {#if totp}
                <span class="flex items-center gap-1.5 text-xs text-muted">
                  <span class="font-mono text-sm text-fg-strong select-text" dir="ltr">{totp.code}</span>
                  {t("profile.totpRemaining", { seconds: totp.remainingSecs })}
                  <button
                    type="button"
                    class="btn-icon shrink-0"
                    aria-label={t("profile.copyTotp")}
                    title={t("profile.copyTotp")}
                    onclick={copyTotp}><Icon name="copy" size={14} /></button
                  >
                </span>
              {/if}
              <button type="button" class="btn btn-danger-ghost btn-sm" onclick={() => (confirmClearTotp = true)}>
                {t("profile.clearTotp")}
              </button>
            </div>
          {/if}
        {/if}
      </div>
    {/if}

    <div class="col-span-6">
      <label class="label" for="pf-tags">{t("profile.tags")}</label>
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
      <div
        class="textarea flex min-h-8 cursor-text flex-wrap items-center gap-1 py-1 focus-within:[border-color:var(--color-primary-500)] {tagError
          ? '[border-color:var(--danger-border)]'
          : ''}"
        onclick={(e) => e.currentTarget.querySelector("input")?.focus()}
      >
        {#each f.tags as tag, i (tag)}
          <span class="inline-flex max-w-40 items-center gap-0.5 rounded bg-wash ps-1.5 text-xs text-fg-2" data-tag>
            <span class="truncate">{tag}</span>
            <button
              type="button"
              class="btn-icon size-5"
              aria-label={t("profile.removeTag", { tag })}
              onclick={() => f.tags.splice(i, 1)}
            >
              <Icon name="x" size={10} />
            </button>
          </span>
        {/each}
        <input
          id="pf-tags"
          class="min-w-24 flex-1 bg-transparent outline-none"
          list="pf-tag-list"
          bind:value={tagDraft}
          oninput={() => tagDraft.includes(",") && commitTags(true)}
          onkeydown={onTagKeydown}
          onblur={() => commitTags()}
          placeholder={f.tags.length ? "" : t("profile.tagsPlaceholder")}
          spellcheck="false"
          autocomplete="off"
          aria-invalid={!!tagError}
          aria-describedby={tagError ? "pf-tags-err pf-tags-help" : "pf-tags-help"}
        />
      </div>
      <datalist id="pf-tag-list">
        {#each tagSuggestions as s (s)}<option value={s}></option>{/each}
      </datalist>
      {#if tagError}<p id="pf-tags-err" class="field-error" role="alert">{tagError}</p>{/if}
      <p id="pf-tags-help" class="help">{t("profile.tagsHelp")}</p>
    </div>
    <div class="col-span-6">
      <label class="label" for="pf-notes">{t("profile.notes")}</label>
      <textarea
        id="pf-notes"
        class="textarea resize-y"
        rows="3"
        maxlength="2000"
        bind:value={f.notes}
        placeholder={t("profile.optional")}
      ></textarea>
    </div>
    <details class="col-span-6 rounded-lg border border-line" bind:open={moreOpen}>
      <summary class="cursor-pointer px-3 py-2 text-sm font-medium text-fg-2 select-none">{t("profile.moreOptions")}</summary>
      <div class="space-y-4 border-t border-line p-3">
        <div>
          <span class="label" id="pf-color">{t("profile.color")}</span>
          <!-- Radio group: arrow keys select; only the selected color is in the tab order -->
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
        {#if !isFileProto && !isDesktop}
          <div>
            <label class="check">
              <input type="checkbox" bind:checked={f.autoLog} aria-describedby="pf-auto-log-help" />
              {t("profile.autoLog")}
            </label>
            <p id="pf-auto-log-help" class="help">{t("profile.autoLogHelp")}</p>
          </div>
          {#if isSsh}
            <div>
              <label class="check">
                <input type="checkbox" bind:checked={f.followCwd} aria-describedby="pf-follow-cwd-help" />
                {t("profile.followCwd")}
              </label>
              <p id="pf-follow-cwd-help" class="help">{t("profile.followCwdHelp")}</p>
            </div>
          {/if}
          <div class="space-y-2">
            <div class="flex items-center justify-between">
              <span class="label mb-0">{t("profile.expectTitle")}</span>
              {#if f.expectRules.length < 10}
                <button
                  type="button"
                  class="btn btn-xs"
                  onclick={() => (f.expectRules = [...f.expectRules, { pattern: "", send: "", once: true }])}
                >
                  <Icon name="plus" size={11} />
                  <span>{t("highlight.add")}</span>
                </button>
              {/if}
            </div>
            {#each f.expectRules as rule, idx (idx)}
              <div class="flex items-center gap-1.5">
                <input
                  class="field h-7 flex-1 font-mono text-xs"
                  dir="ltr"
                  bind:value={rule.pattern}
                  placeholder={t("profile.expectMatchPlaceholder")}
                  aria-label={t("profile.expectMatch", { n: idx + 1 })}
                  spellcheck="false"
                />
                <input
                  class="field h-7 flex-1 font-mono text-xs"
                  dir="ltr"
                  bind:value={rule.send}
                  placeholder={t("profile.expectSendPlaceholder")}
                  aria-label={t("profile.expectSend", { n: idx + 1 })}
                  spellcheck="false"
                />
                <label class="check shrink-0 text-[11px]" title={t("profile.expectOnce")}>
                  <input type="checkbox" bind:checked={rule.once} aria-label={t("profile.expectOnceRule", { n: idx + 1 })} />
                  <span aria-hidden="true">1×</span>
                </label>
                <button
                  type="button"
                  class="btn-icon size-7 shrink-0"
                  aria-label={t("profile.expectRemove", { n: idx + 1 })}
                  title={t("profile.expectRemove", { n: idx + 1 })}
                  onclick={() => (f.expectRules = f.expectRules.filter((_, i) => i !== idx))}
                >
                  <Icon name="x" size={12} />
                </button>
              </div>
            {/each}
          </div>
        {/if}
        {#if isSsh}
          <div>
            <label class="label" for="pf-proxy-cmd">{t("profile.proxyCommand")}</label>
            <input
              id="pf-proxy-cmd"
              class="field font-mono text-xs"
              dir="ltr"
              bind:value={f.proxyCommand}
              maxlength="512"
              placeholder={t("profile.proxyCommandPlaceholder")}
              spellcheck="false"
              autocomplete="off"
              aria-invalid={!!err("proxyCommand")}
              aria-describedby={err("proxyCommand") ? "pf-proxy-cmd-err pf-proxy-cmd-help" : "pf-proxy-cmd-help"}
            />
            {#if err("proxyCommand")}<p id="pf-proxy-cmd-err" class="field-error" role="alert">{err("proxyCommand")}</p>{/if}
            <p id="pf-proxy-cmd-help" class="help">{t("profile.proxyCommandHelp")}</p>
          </div>
          <div class="space-y-2">
            <label class="label" for="pf-proxy-kind">{t("profile.proxy")}</label>
            <select
              id="pf-proxy-kind"
              class="field"
              value={f.proxyKind}
              onchange={(e) => onProxyKindChange(e.currentTarget.value as ProxyKind | "")}
            >
              <option value="">{t("profile.proxyNone")}</option>
              <option value="http">{t("profile.proxyHttp")}</option>
              <option value="socks5">{t("profile.proxySocks5")}</option>
            </select>
            {#if f.proxyKind}
              <div class="grid grid-cols-6 gap-2">
                <div class="col-span-4">
                  <input
                    id="pf-proxy-host"
                    class="field font-mono text-xs"
                    dir="ltr"
                    bind:value={f.proxyHost}
                    placeholder={t("profile.proxyHost")}
                    aria-label={t("profile.proxyHost")}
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
                    placeholder={t("profile.proxyPort")}
                    aria-label={t("profile.proxyPort")}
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
                    placeholder={t("profile.proxyUser")}
                    aria-label={t("profile.proxyUser")}
                    spellcheck="false"
                    autocomplete="off"
                  />
                </div>
                {#if hasProxyUser}
                  <div class="col-span-6">
                    <PasswordInput
                      id="pf-proxy-secret"
                      label={t("profile.proxyPassword")}
                      bind:value={proxySecret}
                      error={err("proxySecret")}
                      help={t("profile.proxyPasswordHelp")}
                      autocomplete="off"
                    />
                    {#if hasProxySecret && f.id}
                      <div class="mt-2 flex items-center justify-between gap-2">
                        <span class="badge"><Icon name="lock" size={11} />{t("profile.hasProxySecret")}</span>
                        <button type="button" class="btn btn-danger-ghost btn-sm" onclick={() => ((clearProxySecret = true), (hasProxySecret = false))}>
                          {t("profile.clearProxySecret")}
                        </button>
                      </div>
                    {/if}
                  </div>
                {/if}
              </div>
            {/if}
          </div>
          <div class="grid grid-cols-2 gap-3">
            <label class="check">
              <input type="checkbox" bind:checked={f.forwardAgent} />
              {t("profile.forwardAgent")}
            </label>
            <label class="check">
              <input type="checkbox" bind:checked={f.compression} />
              {t("profile.compression")}
            </label>
            <label class="check">
              <input type="checkbox" bind:checked={f.conservativeSftp} />
              {t("profile.conservativeSftp")}
            </label>
            {#if !f.conservativeSftp}
              <div>
                <label class="label" for="pf-lanes">{t("profile.sftpLanes")}</label>
                <select class="field" id="pf-lanes" bind:value={f.sftpLanes}>
                  {#each [1,2,4] as n}<option value={n}>{n}</option>{/each}
                </select>
              </div>
            {/if}
            <fieldset class="col-span-2 min-w-0">
              <legend class="sr-only">{t("profile.forwardX11")}</legend>
              <label class="check">
                <input
                  type="checkbox"
                  bind:checked={f.forwardX11}
                  onchange={() => {
                    if (f.forwardX11 && onWindows()) f.forwardX11Trusted = true;
                  }}
                  aria-describedby="pf-x11-help"
                />
                {t("profile.forwardX11")}
              </label>
              <p id="pf-x11-help" class="help ms-5">{t("profile.forwardX11Help")}</p>
              {#if f.forwardX11}
                <label class="check mt-1 ms-5">
                  <input type="checkbox" bind:checked={f.forwardX11Trusted} aria-describedby="pf-x11-trusted-help" />
                  {t("profile.forwardX11Trusted")}
                </label>
                <p id="pf-x11-trusted-help" class="help ms-5">
                  {t(onWindows() ? "profile.forwardX11TrustedHelpWin" : "profile.forwardX11TrustedHelp")}
                </p>
              {/if}
            </fieldset>
          </div>
          <div>
            <label class="label" for="pf-keepalive">{t("profile.keepaliveSecs")}</label>
            <input
              id="pf-keepalive"
              class="field w-36 font-mono text-xs"
              dir="ltr"
              type="number"
              min="0"
              max="3600"
              placeholder={String(inheritedKeepalive ?? 30)}
              bind:value={f.keepaliveSecs}
              aria-invalid={!!err("keepaliveSecs")}
              aria-describedby={err("keepaliveSecs") ? "pf-keepalive-err pf-keepalive-help" : "pf-keepalive-help"}
            />
            {#if err("keepaliveSecs")}<p id="pf-keepalive-err" class="field-error" role="alert">{err("keepaliveSecs")}</p>{/if}
            <p id="pf-keepalive-help" class="help">{t("profile.keepaliveHelp")}</p>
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
            {#each f.tunnels as r, i (r.id)}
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
                  <Icon name="arrow-right" size={13} class="shrink-0 text-muted rtl:-scale-x-100" />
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
              onclick={() => f.tunnels.push({ id: crypto.randomUUID(), kind: "local", bindHost: "127.0.0.1", bindPort: "", destHost: "localhost", destPort: "" })}
            >
              <Icon name="plus" size={12} />{t("profile.addTunnel")}
            </button>
            <p class="help">{t("profile.tunnelsHelp")}</p>
          </fieldset>
        {:else if isFtp}
          <div>
            <label class="check">
              <input type="checkbox" bind:checked={f.ftpActive} aria-describedby="pf-ftp-active-help" />
              {t("profile.ftpActive")}
            </label>
            <p id="pf-ftp-active-help" class="help">{t("profile.ftpActiveHelp")}</p>
            <label class="check">
              <input type="checkbox" bind:checked={f.ftpLatin1} />
              {t("profile.ftpLatin1")}
            </label>
          </div>
        {/if}
        {#if isSsh || isFileProto}
          <div>
            <label class="label" for="pf-max-transfers">{t("profile.maxTransfers")}</label>
            <input
              id="pf-max-transfers"
              class="field w-36 font-mono text-xs"
              dir="ltr"
              type="number"
              min="1"
              max="10"
              placeholder={String(settings.transferParallel)}
              bind:value={f.maxTransfers}
              aria-invalid={!!err("maxTransfers")}
              aria-describedby={err("maxTransfers") ? "pf-max-transfers-err pf-max-transfers-help" : "pf-max-transfers-help"}
            />
            {#if err("maxTransfers")}<p id="pf-max-transfers-err" class="field-error" role="alert">{err("maxTransfers")}</p>{/if}
            <p id="pf-max-transfers-help" class="help">{t("profile.maxTransfersHelp")}</p>
          </div>
        {/if}
        {#if isSsh}
          {@const globalAi = effectiveBrokerDefault()}
          {@const jitAsk = brokerState.status?.jitAsk ?? readStoredJitAsk()}
          {@const showAiNotes = f.aiAccess !== "off" && ((f.aiAccess || globalAi) !== "off" || jitAsk)}
          {@const globalAiLabel = t(globalAi === "read-only" ? "profile.aiAccessShortReadOnly" : globalAi === "ask" ? "profile.aiAccessShortAsk" : "profile.aiAccessShortOff")}
          <div>
            <label class="label" for="pf-ai-access">{t("profile.aiAccess")}</label>
            <select
              id="pf-ai-access"
              class="field w-80 max-w-full"
              aria-describedby="pf-ai-access-help"
              bind:value={f.aiAccess}
            >
              <option value="">{t("profile.aiAccessDefault", { mode: globalAiLabel })}</option>
              <option value="off">{t("profile.aiAccessOff")}</option>
              <option value="read-only">{t("profile.aiAccessReadOnly")}</option>
              <option value="ask">{t("profile.aiAccessAsk")}</option>
              <option value="session">{t("profile.aiAccessSession")}</option>
            </select>
            <p id="pf-ai-access-help" class="help">{t("profile.aiAccessHelp")}</p>
          </div>
          {#if showAiNotes}
            <div>
              <label class="label" for="pf-ai-notes">{t("profile.aiNotes")}</label>
              <textarea
                id="pf-ai-notes"
                class="textarea min-h-16 resize-y text-xs"
                maxlength="500"
                placeholder={t("profile.aiNotesPlaceholder")}
                aria-describedby="pf-ai-notes-help"
                bind:value={f.aiNotes}
              ></textarea>
              <p id="pf-ai-notes-help" class="help">{t("profile.aiNotesHelp")}</p>
            </div>
          {/if}
        {/if}
      </div>
    </details>
  </form>

  {#snippet footer()}
    <button type="button" class="btn" onclick={requestClose}>{t("common.dismiss")}</button>
    <button type="button" class="btn" disabled={busy} onclick={() => void doSave(true)}>
      <Icon name="plug" size={14} />{t("profile.saveAndConnect")}
    </button>
    <button type="submit" form="profile-form" class="btn btn-primary" disabled={busy}>{t("common.save")}</button>
  {/snippet}
</Modal>

{#if identityEditor}
  <IdentityDialog
    identity={identityEditor}
    onsaved={(i) => link(i.id)}
    ondeleted={(id) => {
      if (f.identityId === id) f.identityId = "";
    }}
    onclose={() => (identityEditor = null)}
  />
{/if}
