// IPC contract with the Rust backend. Command names and fields must match src-tauri/src/*.rs exactly.
// Rust uses serde `rename_all = "camelCase"`; Tauri command arguments are sent in camelCase too.
import { Channel, invoke } from "@tauri-apps/api/core";
import { emit, listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { RdpCursorEvent } from "./desktopCursor";
import type { FileProtocol } from "../components/fm/capabilities";
export type { RdpCursorEvent };

export type Protocol = "ssh" | "ftp" | "ftps" | "ftpes" | "telnet" | "serial" | "s3" | "webdav" | "webdavs" | "vnc" | "rdp";
export interface S3Config {
  credentialsProfile?: string | null;
  endpoint: string;
  region: string;
  bucket?: string | null;
  pathStyle?: boolean;
}
export type ProxyKind = "http" | "socks5";
export interface ProxyConfig {
  kind: ProxyKind;
  host: string;
  port: number;
  username?: string | null;
}
export type AuthMethod = "password" | "key" | "agent";
export type TermControl = { dtr: boolean } | { rts: boolean } | "break" | "ip" | "ayt";
export type SerialParity = "none" | "odd" | "even" | "mark" | "space";
export type SerialFlowControl = "none" | "software" | "hardware";
/** Serial line settings (serial.rs SerialSettings); the defaults are 8N1 without flow control */
export interface SerialSettings {
  dataBits: number;
  parity: SerialParity;
  stopBits: number;
  flowControl: SerialFlowControl;
}
/** A serial tab's device, speed and line settings */
export type SerialTarget = { port: string; baud: number; profileId?: string; view?: SerialView } & SerialSettings;
/** Saved serial profile line configuration */
export type SerialProfileConfig = { baud: number; view?: SerialView } & SerialSettings;
/** How the terminal treats the line: open it again when it drops, show bytes, echo what is typed, what Enter sends */
export interface SerialView {
  reopen: boolean;
  hex: boolean;
  echo: boolean;
  lineEnd: SerialLineEnd;
}
export type SerialLineEnd = "CR" | "LF" | "CRLF";
export const SERIAL_LINE_ENDS: Record<SerialLineEnd, string> = { CR: "\r", LF: "\n", CRLF: "\r\n" };
export const SERIAL_VIEW_DEFAULTS: SerialView = { reopen: false, hex: false, echo: false, lineEnd: "CR" };
export const SERIAL_DEFAULTS: SerialSettings = { dataBits: 8, parity: "none", stopBits: 1, flowControl: "none" };
export const SERIAL_DATA_BITS = [5, 6, 7, 8];
export const SERIAL_PARITIES: SerialParity[] = ["none", "odd", "even", "mark", "space"];
export const SERIAL_STOP_BITS = [1, 2];
export const SERIAL_FLOW_CONTROLS: SerialFlowControl[] = ["none", "software", "hardware"];
export type ProfileColor = "red" | "amber" | "green" | "blue" | "purple";
export const PROFILE_COLORS: ProfileColor[] = ["red", "amber", "green", "blue", "purple"];
/** Tag limits per profile (the backend enforces the same; commas separate tags) */
export const TAG_MAX = 32;
export const TAGS_MAX = 20;
export const splitTags = (s: string): string[] =>
  s
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

/** Auto-respond (Expect) rule run on terminal output */
export interface ExpectRule {
  pattern: string;
  send: string;
  once: boolean;
}

export type AiAccessPolicy = "off" | "read-only" | "ask" | "session";
export type ApprovalDecision = "allow-once" | "allow-lease15m" | "allow-lease30m" | "allow-read-only" | "deny";

export interface BrokerTunnel {
  id: string;
  profileId: string;
  profileName: string;
  localHost: string;
  localPort: number;
  remoteHost: string;
  remotePort: number;
}

export interface BrokerActivityEntry {
  id: string;
  at: number;
  client: string;
  target: string;
  tool: string;
  summary: string;
  ok: boolean;
  durationMs: number;
}

export interface BrokerApprovalPrompt {
  requestId: string;
  client: string;
  profileId: string;
  profileName: string;
  /** user@host:port: tells two profiles with the same name apart */
  host: string;
  profileColor?: string | null;
  profileTags?: string[];
  tool: string;
  detail: string;
  detailTruncated?: boolean;
  detailTotalChars?: number;
  readOnly: boolean;
  risky: boolean;
  jit?: boolean;
  /** write_file with the full content, not a patch */
  replacesFile: boolean;
  diffBefore?: string | null;
  diffAfter?: string | null;
  diffTruncated?: boolean;
}

export interface BrokerLeaseInfo {
  profileId: string;
  profileName: string;
  expiresAt: number;
  readOnly: boolean;
}

export interface BrokerStatus {
  enabled: boolean;
  running: boolean;
  defaultPolicy: AiAccessPolicy;
  jitAsk: boolean;
  endpoint: string;
  activeConns: number;
  leases: BrokerLeaseInfo[];
  tunnels: BrokerTunnel[];
  recent: BrokerActivityEntry[];
  /** All waiting requests, the one on screen included */
  pendingApprovals: number;
  /** The request on screen, for a window that missed its event (page reload) */
  pendingPrompt?: BrokerApprovalPrompt | null;
}

export interface BrokerMcpConfig {
  binaryPath: string;
  /** false: the commands below cannot work */
  binaryFound: boolean;
  endpoint: string;
  claudeCliCmd: string;
  genericJson: string;
}

export interface Profile {
  id: string;
  name: string;
  group: string | null;
  host: string;
  port: number;
  username: string;
  auth: AuthMethod;
  keyPath: string | null;
  /** Connect to this server by jumping through this profile (ProxyJump). The jump profile itself can't use a jump. */
  jumpProfileId: string | null;
  /** Connects directly: the group's jump host is not used */
  noJump?: boolean;
  /** Environment color tag (red, amber, green, blue, purple) */
  color?: ProfileColor | null;
  /** Pinned to favorites in the sidebar */
  favorite?: boolean;
  /** Startup command run automatically after connecting */
  startupCommand?: string | null;
  /** Saved tunnels: started automatically after connecting */
  tunnels?: ForwardSpec[];
  /** SSH Agent Forwarding (-A): use the local SSH agent on the remote server */
  forwardAgent?: boolean;
  /** X11 forwarding (-X) */
  forwardX11?: boolean;
  /** Trusted X11 forwarding (-Y): remote apps get full access to the local display */
  forwardX11Trusted?: boolean;
  /** SSH keepalive interval (seconds): null/undefined = 30s default, 0 = off, 5–3600 */
  keepaliveSecs?: number | null;
  /** Connection protocol (default: ssh) */
  protocol?: Protocol;
  /** SSH certificate path (-cert.pub) */
  certPath?: string | null;
  /** HTTP CONNECT / SOCKS5 proxy for the SSH connection */
  proxy?: ProxyConfig | null;
  /** Arbitrary SSH ProxyCommand (e.g. `cloudflared access ssh --hostname %h`, `aws ssm ...`) */
  proxyCommand?: string | null;
  /** SSH compression (-C) */
  compression?: boolean;
  conservativeSftp?: boolean;
  sftpLanes?: 1 | 2 | 4;
  /** FTP: always active mode (otherwise the faster of passive and active is picked after connecting) */
  ftpActive?: boolean;
  ftpLatin1?: boolean;
  /** SSH/Telnet: record every terminal session to the log folder (Settings) */
  autoLog?: boolean;
  /** SSH: install the folder-reporting (OSC 7) hook in every new shell so the file panel can follow it */
  followCwd?: boolean;
  /** Free-form labels for search and the `tag:` filter (at most 20, each at most 32 characters, no commas) */
  tags?: string[];
  /** Free-form notes shown in the host tooltip (at most 2000 characters) */
  notes?: string;
  /** Serial port settings when protocol is "serial" */
  serial?: SerialProfileConfig | null;
  telnet?: { ttype: string; user: string; rfc2217?: SerialProfileConfig } | null;
  /** S3 / S3-compatible settings when protocol is "s3" */
  s3?: S3Config | null;
  /** WebDAV base path when protocol is "webdav" or "webdavs" */
  webdavPath?: string | null;
  /** RDP optional Windows domain when protocol is "rdp" */
  rdpDomain?: string | null;
  rdpWidth?: number | null;
  rdpHeight?: number | null;
  rdpScaleFactor?: number | null;
  rdpQuality?: "lan" | "balanced" | "low" | null;
  /** "auto": NLA or TLS, whichever the server picks */
  rdpSecurity?: "auto" | "nla" | "tls" | null;
  /** Weak TLS for old servers (Windows 7 / Server 2008) */
  rdpLegacyTls?: boolean | null;
  /** FreeRDP 3 engine: RD Gateway "host[:port]" */
  rdpGateway?: string | null;
  /** Empty: the session account */
  rdpPrinters?: boolean | null;
  rdpSmartcards?: boolean | null;
  /** Admin (console) session */
  rdpAdminSession?: boolean | null;
  /** Program started instead of the desktop (alternate shell) */
  rdpStartProgram?: string | null;
  rdpLoadBalanceInfo?: string | null;
  rdpClipboard?: boolean | null;
  rdpKeyboardLayout?: number | null;
  rdpAutoReconnect?: boolean | null;
  rdpMultiMonitor?: boolean | null;
  rdpViewOnly?: boolean | null;
  vncTls?: boolean | null;
  rdpEngine?: "embedded" | "freerdp" | null;
  rdpAudio?: boolean | null;
  rdpMicrophone?: boolean | null;
  rdpSharedFolder?: string | null;
  wolMac?: string | null;
  /** Auto-respond (Expect) rules run on terminal output */
  expectRules?: ExpectRule[];
  /** Linked saved identity: its login replaces this profile's when connecting (the profile keeps a copy) */
  identityId?: string | null;
  /** At most this many transfers at once on this server (1–10); empty = the app setting */
  maxTransfers?: number | null;
  /** Whether a password/passphrase is saved in the vault (the value itself never reaches the frontend) */
  hasSecret: boolean;
  /** Opt-in access level for local AI agents via the zero-secret XAXA Agent Broker (omitted = inherit app default) */
  aiAccess?: AiAccessPolicy | null;
  /** Optional short context hint shared with AI agents in list_targets */
  aiNotes?: string;
  /** Whether a TOTP (2FA) secret is saved in the vault */
  hasTotp?: boolean;
  /** Whether a proxy password is saved in the vault (dropped when the proxy host, port or username changes) */
  hasProxySecret?: boolean;
  /** Whether an encrypted SSH private key is stored directly in the vault */
  hasEmbeddedKey?: boolean;
}

/** A saved login that profiles link instead of copying it */
export interface Identity {
  /** Empty: a new identity */
  id: string;
  name: string;
  username: string;
  auth: AuthMethod;
  keyPath?: string | null;
  certPath?: string | null;
  /** Whether its password/passphrase is saved in the vault (never sent to the frontend) */
  hasSecret?: boolean;
}

/** What the profiles of a group (and its subgroups) use when they leave the field empty; the nearest group wins */
export interface GroupDefaults {
  username?: string | null;
  identityId?: string | null;
  jumpProfileId?: string | null;
  keepaliveSecs?: number | null;
}

export interface Credentials {
  identities: Identity[];
  groupDefaults: Record<string, GroupDefaults>;
}

/** "Log sessions automatically": the backend creates the file before the shell's first output */
export interface AutoLog {
  /** Profile name (sanitized into the file name by the backend) */
  name: string;
  /** Log folder; empty = the app data folder's logs/sessions */
  dir: string;
  plain: boolean;
  timestamps: boolean;
  /** Local time offset from UTC in minutes (east positive) */
  utcOffsetMin: number;
}

/** A new profile is created if id is empty */
export type ProfileInput = Omit<Profile, "hasSecret" | "hasTotp" | "hasProxySecret" | "hasEmbeddedKey">;

/** A profile to save: vault flags are not sent, so saved passwords, TOTP, proxy passwords and embedded keys stay as they are */
export const profileInput = ({
  hasSecret: _,
  hasTotp: __,
  hasProxySecret: ___,
  hasEmbeddedKey: ____,
  ...rest
}: Profile): ProfileInput => rest;

export interface ConnectRequest {
  automaticReconnect?: boolean;
  host: string;
  port: number;
  username: string;
  auth: AuthMethod;
  keyPath: string | null;
  /** For a saved profile: to look up/save the password in the vault */
  profileId: string | null;
  /** Password/passphrase the user entered for this connection; if null the vault is checked */
  secret: string | null;
  /** If true the secret is saved to the vault after a successful login (requires profileId) */
  saveSecret: boolean;
  /** Jump host profile (read from the vault); null = direct connection */
  jumpProfileId: string | null;
  /** Passwords/passphrases the user entered for jump hosts, by jump profile id; missing ones are read from the vault */
  jumpSecrets?: Record<string, string>;
  /** SSH Agent Forwarding (-A) */
  forwardAgent?: boolean;
  /** X11 forwarding (-X) */
  forwardX11?: boolean;
  /** Trusted X11 forwarding (-Y) */
  forwardX11Trusted?: boolean;
  /** X server address from the settings (used when DISPLAY is not set) */
  x11Display?: string;
  /** SSH keepalive interval (seconds) */
  keepaliveSecs?: number | null;
  /** SSH certificate path (-cert.pub) */
  certPath?: string | null;
  /** HTTP CONNECT / SOCKS5 proxy for the SSH connection */
  proxy?: ProxyConfig | null;
  /** Arbitrary SSH ProxyCommand */
  proxyCommand?: string | null;
  /** Typed proxy password for the hop that connects directly (outermost jump host, else the target); null = vault */
  proxySecret?: string | null;
  /** Save proxySecret to the target profile after a successful login (ignored with jump hosts) */
  saveProxySecret?: boolean;
  /** SSH compression (-C) */
  compression?: boolean;
  conservativeSftp?: boolean;
  sftpLanes?: 1 | 2 | 4;
}

/** Rule applied to a file that already exists at the target in an FTP folder transfer */
export type FtpConflict = "overwrite" | "newer" | "size" | "sizeOrNewer" | "skip";
export const FOLDER_POLICIES: FtpConflict[] = ["overwrite", "newer", "size", "sizeOrNewer", "skip"];

export interface FtpConnectRequest {
  host: string;
  port: number;
  protocol: "ftp" | "ftps" | "ftpes";
  username: string;
  profileId: string | null;
  secret: string | null;
  saveSecret: boolean;
  /** Start in active mode (profile setting) */
  ftpActive?: boolean;
  ftpLatin1?: boolean;
  /** The profile's own limit of simultaneous transfers */
  maxTransfers?: number;
}

export interface S3ConnectRequest {
  credentialsProfile?: string | null;
  endpoint: string;
  region: string;
  bucket?: string | null;
  pathStyle?: boolean;
  accessKey: string;
  profileId: string | null;
  secret: string | null;
  saveSecret: boolean;
}

export type S3ConnectResult =
  | { status: "connected"; connId: string }
  | { status: "needSecret" }
  | { status: "authFailed"; message: string };

export interface WebDavConnectRequest {
  host: string;
  port: number;
  tls: boolean;
  basePath?: string | null;
  username: string;
  profileId: string | null;
  secret: string | null;
  saveSecret: boolean;
}

export type WebDavConnectResult = S3ConnectResult;

export interface VncConnectRequest {
  tls?: boolean;
  host: string;
  port: number;
  profileId: string | null;
  secret: string | null;
  saveSecret: boolean;
  jumpProfileId?: string | null;
  /** The jump host's connection the user has signed in to; the session owns it from then on */
  jumpConnId?: string | null;
  viewOnly?: boolean;
}

export type VncConnectResult =
  | ({ status: "certUntrusted" } & TlsCertInfo)
  | { status: "connected"; connId: string; width: number; height: number; name: string }
  | { status: "needSecret" }
  | { status: "authFailed"; message: string };

export interface VncClipboardEvent {
  connId: string;
  text: string;
}

export interface VncClosedEvent {
  connId: string;
  /** null: closed without an error */
  reason: string | null;
}

export interface RdpConnectRequest {
  host: string;
  port: number;
  username: string;
  domain?: string | null;
  width?: number;
  height?: number;
  scaleFactor?: number;
  quality?: "lan" | "balanced" | "low";
  clipboard?: boolean;
  audio?: boolean;
  microphone?: boolean;
  sharedFolder?: string;
  keyboardLayout?: number;
  enableServerPointer?: boolean;
  /** FreeRDP 3 engine: H.264 as YUV planes to the WebGL renderer (default off: FreeRDP composes RGB) */
  gpuVideo?: boolean | null;
  security?: "auto" | "nla" | "tls";
  legacyTls?: boolean;
  gateway?: string;
  printers?: boolean;
  smartcards?: boolean;
  adminSession?: boolean;
  startProgram?: string;
  loadBalanceInfo?: string;
  /** FreeRDP 3 engine: monitor layout sent at connect (TS_UD_CS_MONITOR) */
  monitors?: RdpMonitorInput[];
  profileId: string | null;
  secret: string | null;
  saveSecret: boolean;
  jumpProfileId?: string | null;
  /** Same as VncConnectRequest.jumpConnId */
  jumpConnId?: string | null;
  viewOnly?: boolean;
}

export interface RdpMonitorInput {
  left: number;
  top: number;
  width: number;
  height: number;
  isPrimary: boolean;
  scaleFactor?: number;
}

export interface MonitorInfo {
  index: number;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scaleFactor: number;
  isPrimary: boolean;
}

export interface DesktopWsEndpoint {
  port: number;
  token: string;
}

export interface RdpCapabilitiesEvent {
  connId: string;
  displayControl: boolean;
  clipboard: boolean;
}

export interface RdpMonitorsClosedEvent {
  connId: string;
}

export interface RdpClipboardEvent {
  connId: string;
  text: string;
  /** Asked for right before the user left the tab: taken over although the tab is in the background */
  late?: boolean;
}

export type RdpConnectResult =
  | { status: "connected"; connId: string; width: number; height: number; name: string }
  | { status: "needSecret" }
  | { status: "authFailed"; message: string }
  /** Certificate refused by verification and not the pinned one */
  | ({ status: "certUntrusted" } & TlsCertInfo);

export interface RdpNativeLaunchRequest {
  host: string;
  port: number;
  username: string;
  domain?: string | null;
  profileId?: string | null;
  secret?: string | null;
  saveSecret?: boolean;
  jumpProfileId?: string | null;
  /** Same as VncConnectRequest.jumpConnId */
  jumpConnId?: string | null;
  title?: string | null;
  width?: number;
  height?: number;
  scaleFactor?: number;
  quality?: "lan" | "balanced" | "low";
  clipboard?: boolean;
  audio?: boolean;
  microphone?: boolean;
  multiMonitor?: boolean;
  fullscreen?: boolean;
  autoReconnect?: boolean;
  sharedFolder?: string | null;
  security?: "auto" | "nla" | "tls";
  legacyTls?: boolean;
  gateway?: string;
  printers?: boolean;
  smartcards?: boolean;
  adminSession?: boolean;
  startProgram?: string;
  loadBalanceInfo?: string;
}

export type RdpNativeLaunchResult =
  | { status: "launched"; binary: string; launchId: string }
  | { status: "needSecret" }
  | { status: "authFailed" }
  | { status: "unavailable" }
  /** Trust prompt, then `rdpTrustCert` and launch again (same pin as the embedded client) */
  | ({ status: "certUntrusted" } & TlsCertInfo);

/** FTPS/FTPES (err.ftp.certUntrusted) or RDP (certUntrusted result) certificate that failed verification */
export interface TlsCertInfo {
  host: string;
  port: number;
  /** SHA-256, colon-separated hex */
  fingerprint: string;
  reason: "unknownCa" | "expired" | "hostname" | "invalid";
  /** The fingerprint pinned before; non-empty: the certificate changed */
  previous: string;
}

export type RdpClosedEvent = VncClosedEvent;

export interface ContainerInfo {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  ports: string;
  runtime: string;
}

export interface ServiceInfo {
  unit: string;
  load: string;
  active: string;
  sub: string;
  description: string;
}

export interface HostKeyInfo {
  host: string;
  port: number;
  algorithm: string;
  /** SHA256:base64 format (same as OpenSSH) */
  fingerprint: string;
}

export type ConnectResult =
  /** warnings: X11 problems found while connecting (error keys), omitted when empty */
  | { status: "connected"; connId: string; warnings?: string[]; kex?: string }
  /** hop: which hop presented the key; jumpId: the jump host's profile id (hop "jump") */
  | ({ status: "hostKeyUnknown"; hop: Hop; jumpId?: string } & HostKeyInfo)
  | ({ status: "hostKeyChanged"; previousFingerprint: string; hop: Hop; jumpId?: string } & HostKeyInfo)
  /** jumpId: profile id of the jump host that asks (hop "jump") */
  | { status: "needSecret"; kind: "password" | "passphrase" | "proxyPassword"; hop: Hop; jumpId?: string }
  | { status: "authFailed"; message: string; hop: Hop; jumpId?: string }
  /** 2FA / keyboard-interactive: the server asks a question (e.g. "Verification code:"). Answer: sshAuthRespond(pendingId, …) */
  | { status: "needInteractive"; pendingId: string; hop: Hop; jumpId?: string; name: string; instructions: string; prompts: InteractivePrompt[] };

export interface InteractivePrompt {
  /** The server's text, or "connect.password" when the app itself asks for the account password */
  text: string;
  /** If false the answer is entered hidden (password/code) */
  echo: boolean;
}

/** Trusted server key in the vault */
export interface KnownHost {
  /** known_hosts format: `host` or `[host]:port` */
  host: string;
  algorithm: string;
  /** SHA256:… */
  fingerprint: string;
}

/** At which stage input is needed from the user: jump host or target. In host key results host/port already identify the stage. */
export type Hop = "jump" | "target";

export interface VaultStatus {
  /** Whether the vault file exists (otherwise the first-run screen) */
  exists: boolean;
  unlocked: boolean;
  /** An unencrypted profiles.json from an old version exists: imported and deleted once the vault is created */
  legacyProfiles: boolean;
  /** Identifies the open vault (stable over lock/unlock); missing while locked */
  id?: string | null;
  /** After a wrong master password: when the backup that can be opened instead was written (ms) */
  backupAt?: number;
}

export interface VaultLocation {
  dir: string;
  isCustom: boolean;
}

export interface TotpCode {
  code: string;
  remainingSecs: number;
}

export interface Snippet {
  id: string;
  name: string;
  command: string;
  execute: boolean;
}

/** Line endings of a text file; a restore writes the version back with them */
export type Eol = "lf" | "crlf" | "mixed";

/** One editor save of a remote text file (versions_put): a later save of the same session updates its version */
export interface FileVersionInput {
  sessionId: string;
  profileId: string | null;
  /** Lowercase protocol id, e.g. "sftp" */
  protocol: string;
  /** `user@host:port` */
  host: string;
  path: string;
  before: string;
  after: string;
  sudo: boolean;
  eol: Eol;
  bom: boolean;
}

/** A kept file version without its content (versions_list); added/removed are computed by the backend */
export interface FileVersionMeta extends Omit<FileVersionInput, "before" | "after"> {
  id: string;
  /** Unix time in milliseconds */
  createdAt: number;
  updatedAt: number;
  beforeBytes: number;
  afterBytes: number;
  added: number;
  removed: number;
}

export interface FileVersion extends FileVersionMeta {
  before: string;
  after: string;
}

/** git_head result: read from .git, never by running git */
export interface GitHead {
  /** Repository folder, in the caller's namespace (a Linux path for WSL) */
  root: string;
  /** Checked-out branch; null when HEAD is detached */
  branch: string | null;
  /** Short commit id (7) of a detached HEAD */
  sha: string | null;
  /** Commits on the branch but not on its upstream, as of the last fetch; null when unknown */
  ahead: number | null;
  /** Commits on the upstream but not on the branch, as of the last fetch; null when unknown */
  behind: number | null;
  /** Main repository folder when this is a linked worktree (git worktree add); null otherwise */
  worktreeOf?: string | null;
  /** In-progress git operation ("merging", "rebasing", "cherry-picking", "reverting") */
  state?: "merging" | "rebasing" | "cherry-picking" | "reverting" | null;
}

export interface GitFileStat {
  /** Relative to the root, `/`-separated */
  path: string;
  insertions: number;
  deletions: number;
}

/** Read-only in-memory snapshot of a repository's state (HEAD + per-file diff stats + untracked files + fingerprints) */
export interface GitSnapshot {
  root: string;
  /** Full HEAD commit hash (40/64 hex chars); null on an unborn branch */
  head: string | null;
  files: GitFileStat[];
  untracked: string[];
  /** Content fingerprints of dirty and untracked files (detects zero-net edits, binary changes, reverts) */
  fingerprints?: Record<string, string>;
  /** What gitChangeSummary would say for the badge at that moment */
  summary?: GitChangeSummary;
}

/** git_change_summary result: uncommitted changes against HEAD */
export interface GitChangeSummary {
  root: string;
  /** Tracked files changed against HEAD, staged or not */
  files: number;
  untracked: number;
  /** Lines added and removed in tracked files (0 before the first commit) */
  insertions: number;
  deletions: number;
  /** The root is a linked worktree (git worktree add), not the main one */
  worktree: boolean;
  /** Unmerged/conflicted files */
  conflicts?: number;
}

export type GitChangeKind = "modified" | "added" | "deleted" | "renamed" | "untracked" | "conflict";

export interface GitChange {
  /** Relative to the root, `/`-separated */
  path: string;
  /** Path in HEAD of a renamed file */
  orig: string | null;
  kind: GitChangeKind;
  /** Has staged changes in the git index */
  staged?: boolean;
  /** Has unstaged changes in the working tree */
  unstaged?: boolean;
  insertions?: number | null;
  deletions?: number | null;
}

export interface GitBranch {
  name: string;
  current: boolean;
  upstream: string | null;
}

export interface GitChangedFiles {
  root: string;
  files: GitChange[];
  /** More files changed than listed */
  truncated: boolean;
}

/** One file in HEAD and in the working tree; texts are null when absent there, binary or too large */
export interface GitFileDiff {
  before: string | null;
  after: string | null;
  binary: boolean;
  tooLarge: boolean;
}

export interface GitWorktree {
  /** As git prints it; the first one is the main worktree */
  path: string;
  branch: string | null;
  /** Short commit id (7) */
  sha: string | null;
  locked: boolean;
  /** Its folder is gone: only gitWorktreePrune can drop it */
  prunable: boolean;
}

export interface ShellInfo {
  /** local_open selects by this; the path itself for most shells */
  id: string;
  name: string;
  path: string;
  /** Arguments from detection (e.g. WSL: -d <distro>); the webview can't change them */
  args: string[];
}

/** A folder picked or dropped in the OS: a WSL distro's folder is that distro and its Linux path, else a host path */
export interface FolderTarget {
  distro: string | null;
  path: string;
  /** On a fixed local drive (WSL mounts those under /mnt; not a network or removable drive) */
  fixedDrive: boolean;
}

export type EntryKind = "file" | "dir" | "symlink" | "other";

export interface FileEntry {
  name: string;
  path: string;
  kind: EntryKind;
  size: number;
  /** unix seconds */
  mtime: number | null;
  /** unix permission bits (e.g. 0o755); null if unknown */
  perms: number | null;
  /** numeric owner/group ids (SFTP, local unix); null if unknown */
  uid?: number | null;
  gid?: number | null;
  /** symlink target as stored in the link; null if unknown or not a link */
  target?: string | null;
}

export type ForwardKind = "local" | "dynamic" | "remote";

export interface ForwardSpec {
  kind: ForwardKind;
  bindHost: string;
  bindPort: number;
  /** target for local and remote forwarding; null for dynamic */
  destHost: string | null;
  destPort: number | null;
}

export interface ActiveForward {
  traffic?: [number, number];
  /** Why the last connection through the tunnel failed */
  error?: string | null;
  id: string;
  connId: string;
  spec: ForwardSpec;
}

// Events (Rust `app.emit`)
export interface TermExitEvent {
  termId: string;
  code: number | null;
  /** The error that ended it (a dropped line, a device pulled out) */
  reason: string | null;
}
/** The Telnet server starts (or stops) echoing the input itself */
export interface TermEchoEvent {
  termId: string;
  remote: boolean;
}
export interface SshClosedEvent {
  connId: string;
  reason: string | null;
}
export interface FtpClosedEvent {
  connId: string;
  reason: string;
}
export interface TransferProgressEvent {
  transferId: string;
  done: number;
  total: number;
  /** file being transferred right now (changes during a folder transfer) */
  current: string;
  /** What is already there is being compared with the source: done covers it, nothing is transferred yet */
  checking?: boolean;
}
export interface ForwardClosedEvent {
  forwardId: string;
  error: string | null;
}

export const onTermExit = (cb: (e: TermExitEvent) => void): Promise<UnlistenFn> =>
  listen<TermExitEvent>("term-exit", (e) => cb(e.payload));
export const onTermEcho = (cb: (e: TermEchoEvent) => void): Promise<UnlistenFn> =>
  listen<TermEchoEvent>("term-echo", (e) => cb(e.payload));
export const onSshClosed = (cb: (e: SshClosedEvent) => void): Promise<UnlistenFn> =>
  listen<SshClosedEvent>("ssh-closed", (e) => cb(e.payload));
export interface SignRequest { id: string; connId: string; host: string; fingerprint: string }
export const onSshSign = (cb: (e: SignRequest) => void): Promise<UnlistenFn> =>
  listen<SignRequest>("ssh-sign", (e) => cb(e.payload));
export interface SshWarningEvent {
  connId: string;
  /** Error key (translated with errorText) */
  message: string;
}
export const onSshWarning = (cb: (e: SshWarningEvent) => void): Promise<UnlistenFn> =>
  listen<SshWarningEvent>("ssh-warning", (e) => cb(e.payload));
export const onFtpClosed = (cb: (e: FtpClosedEvent) => void): Promise<UnlistenFn> =>
  listen<FtpClosedEvent>("ftp-closed", (e) => cb(e.payload));
/** Entries a long remote operation has finished (see opCancel) */
export const onOpProgress = (cb: (e: { id: string; done: number }) => void): Promise<UnlistenFn> =>
  listen<{ id: string; done: number }>("op-progress", (e) => cb(e.payload));
export const onVncClipboard = (cb: (e: VncClipboardEvent) => void): Promise<UnlistenFn> =>
  listen<VncClipboardEvent>("vnc-clipboard", (e) => cb(e.payload));
export const onVncClosed = (cb: (e: VncClosedEvent) => void): Promise<UnlistenFn> =>
  listen<VncClosedEvent>("vnc-closed", (e) => cb(e.payload));
export interface RdpNativeFailedEvent {
  launchId: string;
  code: number | null;
  /** The last line FreeRDP wrote */
  detail: string | null;
  badPassword: boolean;
}
export const onRdpNativeFailed = (cb: (e: RdpNativeFailedEvent) => void): Promise<UnlistenFn> =>
  getCurrentWebviewWindow().listen<RdpNativeFailedEvent>("rdp-native-failed", (e) => cb(e.payload));
/** A native session ended normally and its typed password was saved */
export const onRdpNativeSaved = (cb: () => void): Promise<UnlistenFn> =>
  getCurrentWebviewWindow().listen("rdp-native-saved", () => cb());
export const onRdpClosed = (cb: (e: RdpClosedEvent) => void): Promise<UnlistenFn> =>
  listen<RdpClosedEvent>("rdp-closed", (e) => cb(e.payload));
export const onRdpCapabilities = (cb: (e: RdpCapabilitiesEvent) => void): Promise<UnlistenFn> =>
  listen<RdpCapabilitiesEvent>("rdp-capabilities", (e) => cb(e.payload));
export const onRdpMonitorsClosed = (cb: (e: RdpMonitorsClosedEvent) => void): Promise<UnlistenFn> =>
  listen<RdpMonitorsClosedEvent>("rdp-monitors-closed", (e) => cb(e.payload));
export const onRdpClipboard = (cb: (e: RdpClipboardEvent) => void): Promise<UnlistenFn> =>
  listen<RdpClipboardEvent>("rdp-clipboard", (e) => cb(e.payload));
export interface RdpStatsEvent {
  connId: string;
  fps: number;
  wireBytesPerSec: number;
  codec: string;
  hwDecode: boolean;
}
/** About once a second from a VNC session: updates a second, wire rate, last encoding and quality tier */
export interface VncStatsEvent {
  canResize: boolean;
  connId: string;
  fps: number;
  wireBytesPerSec: number;
  encoding: string;
  quality: "lossless" | "high" | "low";
}
export const onVncStats = (cb: (e: VncStatsEvent) => void): Promise<UnlistenFn> =>
  listen<VncStatsEvent>("vnc-stats", (e) => cb(e.payload));
export const onRdpCursor = (cb: (e: RdpCursorEvent) => void): Promise<UnlistenFn> =>
  listen<RdpCursorEvent>("rdp-cursor", (e) => cb(e.payload));
export const onRdpStats = (cb: (e: RdpStatsEvent) => void): Promise<UnlistenFn> =>
  listen<RdpStatsEvent>("rdp-stats", (e) => cb(e.payload));
export const onTransferProgress = (cb: (e: TransferProgressEvent) => void): Promise<UnlistenFn> =>
  listen<TransferProgressEvent>("transfer-progress", (e) => cb(e.payload));
/** Number of files found while scanning a folder transfer (the total isn't known yet) */
export interface TransferScanEvent {
  transferId: string;
  files: number;
  /** Only once a folder transfer is planned: files is final, with its first remote paths (bounded) */
  paths?: string[];
  /** With paths: files the conflict rule leaves out, if any */
  skipped?: number;
}
export const onTransferScan = (cb: (e: TransferScanEvent) => void): Promise<UnlistenFn> =>
  listen<TransferScanEvent>("transfer-scan", (e) => cb(e.payload));
export type DirectDrag = { status: "unsupported" | "cancelled" | "fetching" } | { status: "dropped"; dir: string };

/** Windows: a drop target asks for the dragged items (drag id); answer with api.dragOutReady, then api.dragOutDone */
export const onDragOutFetch = (cb: (id: string) => void): Promise<UnlistenFn> =>
  listen<string>("drag-out-fetch", (e) => cb(e.payload));

/** Windows: the drop target let go of a drag (done, or cancelled while its files still download); its cache is gone */
export const onDragOutEnd = (cb: (id: string) => void): Promise<UnlistenFn> =>
  listen<string>("drag-out-end", (e) => cb(e.payload));

/** A dropped item: names from the selected item down to it; size only when known (unix seconds for mtime) */
export type DragOutEntry = { path: string[]; dir: boolean; size?: number; mtime?: number | null };

/** Rule for same-named files inside when transferring a folder onto an existing folder */
export type FolderPolicy = FtpConflict;
export const onForwardClosed = (cb: (e: ForwardClosedEvent) => void): Promise<UnlistenFn> =>
  listen<ForwardClosedEvent>("forward-closed", (e) => cb(e.payload));
/** The backend could not write the session recording and stopped */
export interface SessionLogErrorEvent {
  termId: string;
  /** The failed log (session_log_start's result); a stopped or replaced log reports with its own id */
  logId: number;
  message: string;
}
export const onSessionLogError = (cb: (e: SessionLogErrorEvent) => void): Promise<UnlistenFn> =>
  listen<SessionLogErrorEvent>("session-log-error", (e) => cb(e.payload));

/** A Host entry in ~/.ssh/config without wildcard characters */
export interface SshConfigHost {
  alias: string;
  host: string;
  port: number;
  username: string | null;
  keyPath: string | null;
  /** Raw ProxyJump value (`[user@]host[:port]`, may be a comma-separated multi-jump) or one mapped from `ProxyCommand ssh -W %h:%p` */
  proxyJump: string | null;
  /** Arbitrary ProxyCommand imported from ~/.ssh/config */
  proxyCommand?: string | null;
  /** LocalForward / RemoteForward / DynamicForward lines as saved tunnels */
  tunnels: ForwardSpec[];
  /** ForwardX11 yes (only present when true) */
  forwardX11?: boolean;
  /** ForwardX11Trusted yes (only present when true) */
  forwardX11Trusted?: boolean;
  /** Settings not imported, one reason per line */
  skipped: SshConfigSkip[];
}
export type SshConfigSkip = "proxyCommand" | "forwardUnsupported" | "forwardInvalid";

export interface ProfileImportItem {
  profile: ProfileInput;
  secret?: string | null;
  /** Index of the earlier item that is its jump host */
  jumpItem?: number;
}

/** FileZilla / MobaXterm / PuTTY import entry */
export interface ImportedHost {
  name: string;
  group: string | null;
  host: string;
  port: number;
  username: string | null;
  protocol?: Protocol;
  auth: AuthMethod;
  keyPath: string | null;
  password?: string | null;
  /** ssh config / MobaXterm gateway: raw ProxyJump value */
  proxyJump?: string | null;
  /** ssh config arbitrary ProxyCommand */
  proxyCommand?: string | null;
  /** MobaXterm "Execute command": saved only when the user opts in */
  startupCommand?: string | null;
  /** FileZilla: the password is protected by the FileZilla master password and was not imported */
  passwordLocked?: boolean;
  /** FileZilla: the site uses active FTP mode */
  ftpActive?: boolean;
  /** PuTTY X11Forward (never trusted) */
  forwardX11?: boolean;
  /** ssh config ForwardX11Trusted */
  forwardX11Trusted?: boolean;
}

/** Importer result: one reason per skipped session ("RDP", "VNC"…, or "invalidHost" / "unsupported") */
export interface ImportResult {
  hosts: ImportedHost[];
  skipped: string[];
}

export type SshKeyType = "ed25519" | "ed25519-sk" | "ecdsa-sk" | "rsa-3072" | "rsa-4096" | "ecdsa-p256" | "ecdsa-p384" | "ecdsa-p521";

export interface GeneratedKey {
  privatePath: string;
  publicPath: string;
  publicKey: string;
  fingerprint: string;
}

export interface LocalTermStats {
  termId: string;
  cpuTicks: number;
  /** bytes */
  rss: number;
  processes: number;
}

export interface LocalStats {
  totalTicks: number;
  terminals: LocalTermStats[];
}

/** Remote Linux server summary; ssh_stats returns an error if there is no /proc */
export interface ServerStats {
  hostname: string;
  /** CPU usage (%) relative to the previous sample; null on the first call */
  cpu: number | null;
  cores: number;
  load1: number;
  /** bytes */
  memTotal: number;
  memUsed: number;
  /** network speed excluding lo and virtual interfaces, bytes/s; null on the first call or when counters reset */
  netRx: number | null;
  netTx: number | null;
  /** seconds */
  uptime: number;
  /** `who` sessions, sorted by name */
  users: { name: string; sessions: number }[];
  /** real file systems ("/" first, at most 8), bytes */
  disks: { mount: string; total: number; used: number }[];
  /** listening TCP sockets (at most 12), sorted by port */
  ports?: { port: number; bind: string; process: string | null }[];
}

export type ExternalEditStatus = "opened" | "draft" | "offline" | "uploading" | "uploaded" | "conflict" | "blocked" | "error" | "closed";

export interface ExternalEditPreview {
  baseline: string;
  draft: string;
  remote: string | null;
  issue: string | null;
}

/** A text save that can be kept as a file version: the server content before and after it (each ≤ 5 MiB, no NUL) */
export interface ExternalEditCapture {
  before: string;
  after: string;
}

export interface ExternalEditEvent {
  editId: string;
  connId: string;
  remotePath: string;
  protocol: FileProtocol;
  status: ExternalEditStatus;
  message: string | null;
  /** Only on "uploaded"; null for binary or oversized files */
  capture: ExternalEditCapture | null;
  /** "uploaded" without a capture because a side is over the 5 MiB version limit (not binary) */
  tooLarge: boolean;
}

/** The vault was locked (manually, on timeout or from another window) */
export const onVaultLocked = (cb: () => void): Promise<UnlistenFn> => listen("vault-locked", () => cb());

/** A sync tool left a conflict copy of the vault file in its folder (main window only) */
export const onVaultConflict = (cb: () => void): Promise<UnlistenFn> => listen("vault-conflict", () => cb());
/** The vault file was replaced by one the open key can't read (error key) */
export const onVaultForeign = (cb: (error: string) => void): Promise<UnlistenFn> => listen<string>("vault-foreign", (e) => cb(e.payload));
export const onVaultSynced = (cb: () => void): Promise<UnlistenFn> => listen("vault-synced", () => cb());

/** The vault was deleted in some window: every window drops what belonged to its owner */
export const onVaultReset = (cb: () => void): Promise<UnlistenFn> => listen("vault-reset", () => cb());
/** Another window unlocked the vault (the backend only announces locking) */
export const onVaultUnlocked = (cb: () => void): Promise<UnlistenFn> => listen("vault-unlocked", () => cb());
export const announceVaultUnlocked = (): Promise<void> => emit("vault-unlocked");
export const onBrokerApproval = (cb: (p: BrokerApprovalPrompt) => void): Promise<UnlistenFn> =>
  listen<BrokerApprovalPrompt>("broker-approval-request", (e) => cb(e.payload));
export const onBrokerApprovalResolved = (cb: (payload: { requestId: string }) => void): Promise<UnlistenFn> =>
  listen<{ requestId: string }>("broker-approval-resolved", (e) => cb(e.payload));
export const onBrokerActivity = (cb: (a: BrokerActivityEntry) => void): Promise<UnlistenFn> =>
  listen<BrokerActivityEntry>("broker-activity", (e) => cb(e.payload));
export const onBrokerStatusChanged = (cb: () => void): Promise<UnlistenFn> =>
  listen("broker-status-changed", () => cb());

/** Closing the main window or tray Quit while the frontend asked to confirm quitting (setQuitConfirm) */
export type LaunchRequest =
  | { kind: "profile"; name: string; sftp: boolean }
  | { kind: "local" }
  | {
      kind: "ssh";
      host: string;
      port: number;
      portGiven: boolean;
      username: string | null;
      keyPath: string | null;
      sftp: boolean;
      remotePath: string | null;
    }
  | {
      kind: "ftp";
      protocol: "ftp" | "ftps" | "ftpes";
      host: string;
      port: number;
      portGiven: boolean;
      username: string | null;
      remotePath: string | null;
    }
  | { kind: "telnet"; host: string; port: number; portGiven: boolean };

export const onQuitRequested = (cb: () => void): Promise<UnlistenFn> => listen("quit-requested", () => cb());

export const onLaunchRequest = (cb: () => void): Promise<UnlistenFn> => listen("launch-request", () => cb());

export const onExternalEdit = (cb: (e: ExternalEditEvent) => void): Promise<UnlistenFn> =>
  listen<ExternalEditEvent>("external-edit", (e) => cb(e.payload));

/** Terminal output arrives as raw bytes (Channel<&[u8]> → ArrayBuffer) */
export type TermOutput = (bytes: Uint8Array) => void;

const channelEnds = new WeakMap<TermOutput, Promise<void>>();

function outputChannel(onOutput: TermOutput): Channel<ArrayBuffer> {
  const ch = new Channel<ArrayBuffer>();
  ch.onmessage = (buf) => onOutput(new Uint8Array(buf));
  // Called by Tauri once every message of a dropped channel was delivered (not in its public types)
  const end = ch as unknown as { cleanupCallback?: () => void };
  const cleanup = end.cleanupCallback;
  channelEnds.set(
    onOutput,
    new Promise((resolve) => {
      end.cleanupCallback = () => {
        cleanup?.call(ch);
        resolve();
      };
    }),
  );
  return ch;
}

/**
 * After another channel took the terminal over: resolves when the last output sent to this one has arrived. Large
 * messages are fetched by the page and can come later than the reply of `termAttach`. At most 500 ms.
 */
export const outputDrained = (onOutput: TermOutput): Promise<void> =>
  Promise.race([channelEnds.get(onOutput), new Promise<void>((resolve) => setTimeout(resolve, 500))]);

/** desktop_ws.rs and vnc.rs count on reports of this size */
const ACK_BYTES = 4 * 1024 * 1024;
const PACK = 10;

/** One frame; `drawn` is called once it is on the canvas or dropped */
export type VncOutput = (frame: Uint8Array, drawn: () => void) => void;

/** What a frame counts in the backend's limit (vnc.rs frame_cost): a JPEG tile by its decoded pixels */
const frameCost = (frame: Uint8Array): number =>
  frame[0] === 8 ? (frame[5] | (frame[6] << 8)) * (frame[7] | (frame[8] << 8)) * 4 : frame.byteLength;

/** Frame channel that reports what was drawn, so the backend never queues more than about two screens. */
function vncChannel(onFrame: VncOutput, id?: string) {
  let connId = id;
  let received = 0;
  const report = () => {
    if (!connId || received < ACK_BYTES) return;
    void invoke<void>("vnc_ack", { connId, bytes: received });
    received = 0;
  };
  const deliver = (frame: Uint8Array) => {
    const cost = frameCost(frame);
    onFrame(frame, () => {
      received += cost;
      report();
    });
  };
  const channel = outputChannel((data) => {
    if (data[0] !== PACK) return deliver(data);
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    for (let at = 1; at < data.byteLength; ) {
      const end = at + 4 + view.getUint32(at, true);
      deliver(data.subarray(at + 4, end));
      at = end;
    }
  });
  /** Frames can arrive before the connection id: they are reported once it is known, as no later one may come. */
  const connected = (id: string) => {
    connId = id;
    report();
  };
  return { channel, connected };
}

/** Part of the remote desktop a window shows */
type ViewRegion = { x: number; y: number; w: number; h: number };

/** Counts the drawn bytes of an RDP view (the monitor window `mirrorId`, or the main one) and reports them. */
export function rdpDrawn(connId: string, mirrorId?: string): (bytes: number) => void {
  let drawn = 0;
  return (bytes) => {
    drawn += bytes;
    if (drawn < ACK_BYTES) return;
    void invoke<void>("rdp_ack", { connId, ...(mirrorId ? { mirrorId } : {}), bytes: drawn }).catch(() => {});
    drawn = 0;
  };
}

export type ClipSource = "app" | "terminal" | "osc52" | "paste" | "editor" | "desktop";
export interface ClipEntry {
  id: string;
  text: string;
  /** Unix time in milliseconds */
  at: number;
  source: ClipSource;
  /** Tab, host or file it came from */
  target?: string;
  pinned: boolean;
}
/** clear: the unpinned entries; with clearPinned the pinned ones too */
export interface ClipEdit {
  remove?: string[];
  pin?: { id: string; pinned: boolean };
  clear?: boolean;
  clearPinned?: boolean;
}

// Every invoke is its own request, and WebView2 may deliver two of them in the wrong order ("printf '" → "prin tf'",
// a key-up before its key-down). So the input of a terminal or remote desktop has one request under way; the rest waits.

/** After this long without an answer the next request goes out anyway */
const ANSWER_MS = 2000;
const CTRL_C = "\x03";
interface QueuedRequest {
  cmd: string;
  args: Record<string, unknown>;
  /** A pointer move that changes no button: a later one may replace it */
  move?: boolean;
  // Only of a request that had to wait
  result: Promise<void>;
  answer?: (request: Promise<void>) => void;
  drop: (error: string) => void;
}
/** Per terminal or desktop connection: the request under way, then the waiting ones */
const inputQueues = new Map<string, QueuedRequest[]>();

/** join: puts the request into the last waiting one, if it can */
function sendInOrder(
  id: string,
  cmd: string,
  args: QueuedRequest["args"],
  { move, join }: { move?: boolean; join?: (last: QueuedRequest) => boolean } = {},
): Promise<void> {
  const request = { cmd, args, move } as QueuedRequest;
  const queue = inputQueues.get(id);
  if (!queue) {
    const started = [request];
    inputQueues.set(id, started);
    return sendFirst(id, started);
  }
  const last = queue[queue.length - 1];
  if (queue.length > 1 && join?.(last)) return last.result;
  request.result = new Promise((resolve, reject) => {
    request.answer = resolve;
    request.drop = reject;
  });
  queue.push(request);
  return request.result;
}

function sendFirst(id: string, queue: QueuedRequest[]): Promise<void> {
  const { cmd, args, answer } = queue[0];
  const request = invoke<void>(cmd, args);
  answer?.(request);
  let done = false;
  const next = () => {
    clearTimeout(timer);
    if (done) return; // answered after the time ran out
    done = true;
    queue.shift();
    if (queue.length) void sendFirst(id, queue);
    else inputQueues.delete(id);
  };
  const timer = setTimeout(next, ANSWER_MS);
  request.then(next, next);
  return request;
}

function dropWaiting(id: string, error: string, keep: (request: QueuedRequest) => boolean = () => false): void {
  const queue = inputQueues.get(id);
  for (const request of queue?.splice(1) ?? []) {
    if (keep(request)) queue!.push(request);
    else request.drop(error);
  }
}

function writeInOrder(termId: string, data: string | number[]): Promise<void> {
  return sendInOrder(termId, typeof data === "string" ? "term_write" : "term_write_raw", { termId, data }, {
    join: ({ args }) => {
      // Ctrl+C stays alone: only then does the backend cancel a running file transfer (Terminals::input)
      if (args.data === CTRL_C || data === CTRL_C || typeof args.data !== typeof data) return false;
      args.data = typeof data === "string" ? (args.data as string) + data : (args.data as number[]).concat(data);
      return true;
    },
  });
}

/** Of several waiting moves only the latest is sent; button changes and wheel steps all are */
function pointerInOrder(connId: string, cmd: string, args: { x: number; y: number; buttons: number; wheelDelta?: number; wheelX?: number }): Promise<void> {
  const before = inputQueues.get(connId)?.filter((r) => r.cmd === cmd).pop();
  const move = !args.wheelDelta && !args.wheelX && before?.args.buttons === args.buttons;
  return sendInOrder(connId, cmd, { connId, ...args }, {
    move,
    join: (last) => {
      if (!move || !last.move) return false;
      last.args = { connId, ...args };
      return true;
    },
  });
}

/** Nothing may stay held down on the server: releases still go out, then the disconnect */
function disconnectInOrder(connId: string, kind: "vnc" | "rdp"): Promise<void> {
  dropWaiting(connId, `err.${kind}.closed`, ({ cmd, args }) =>
    cmd === "rdp_release_all" || args.down === false || (args.buttons === 0 && !args.wheelDelta && !args.wheelX));
  return sendInOrder(connId, `${kind}_disconnect`, { connId });
}

export const api = {
  // Master vault: while locked, every command that needs profiles, passwords, known_hosts or snippets returns a "vault locked" error
  vaultStatus: () => invoke<VaultStatus>("vault_status"),
  /** Merges the conflict copies in the vault folder; the number merged */
  /** Copies merged, copies saved with another master password */
  vaultMergeConflicts: () => invoke<[number, number]>("vault_merge_conflicts"),
  /** First-run setup; at least 10 characters. Imports and deletes an old profiles.json if present. Returns with the vault unlocked. */
  vaultCreate: (password: string) => invoke<void>("vault_create", { password }),
  /** "Wrong master password" on a wrong password (the delay grows with repeated attempts) */
  vaultUnlock: (password: string) => invoke<void>("vault_unlock", { password }),
  /** Only after a wrong password. True: the backup was opened; false: the password opened the vault itself */
  vaultUnlockBackup: (password: string) => invoke<boolean>("vault_unlock_backup", { password }),
  /** Unlocks with the vault key remembered in the OS keychain */
  vaultUnlockRemembered: () => invoke<void>("vault_unlock_remembered"),
  /** Writes (true) or deletes (false) the unlocked vault's key in the OS keychain */
  vaultRemember: (enabled: boolean) => invoke<void>("vault_remember", { enabled }),
  vaultLock: () => invoke<void>("vault_lock"),
  /** Resolves once the password is changed; a string: the remembered key could not be updated (why) */
  vaultChangePassword: (current: string, next: string) => invoke<string | null>("vault_change_password", { current, next }),
  /** Permanently deletes the vault and everything in it (irreversible) */
  vaultReset: () => invoke<void>("vault_reset"),
  /** Writes profiles, passwords, snippets, known_hosts and the app settings to a file encrypted with a separate password */
  vaultExport: (path: string, password: string, settings: object | null) =>
    invoke<void>("vault_export", { path, password, settings }),
  /** Merges an encrypted export file; returns the number of profiles added and the settings it carries (if any) */
  vaultImport: (path: string, password: string) =>
    invoke<{ added: number; settings?: Record<string, unknown> }>("vault_import", { path, password }),
  /** Vault folder (BYO sync: Syncthing/Nextcloud/iCloud/Git) */
  vaultLocationGet: () => invoke<VaultLocation>("vault_location_get"),
  /** err.vault.folderHasVault unless switchVault is set: the folder has another vault, which would be opened instead */
  vaultLocationSet: (dir: string | null, switchVault = false) => invoke<VaultLocation>("vault_location_set", { dir, switchVault }),
  /** Only while the chosen vault folder is missing (err.vault.folderMissing); nothing in that folder is touched */
  vaultUseDefaultFolder: () => invoke<void>("vault_use_default_folder"),

  snippetsGet: () => invoke<Snippet[]>("snippets_get"),
  /** base: the list the change was made from; what others changed since is kept. Resolves to the saved list. */
  snippetsSet: (snippets: Snippet[], base: Snippet[]) => invoke<Snippet[]>("snippets_set", { snippets, base }),

  /** null: in-app updates; "package": deb/rpm, release page only; "external": portable or a package manager */
  updatesManagedExternally: () => invoke<"package" | "external" | "store" | null>("updates_managed_externally"),

  /** Hides the window content from screenshots/recording (Windows, macOS; no effect on Linux) */
  setContentProtection: (enabled: boolean) => invoke<void>("set_content_protection", { enabled }),
  desktopSession: () => invoke<string>("desktop_session"),
  testX11Display: (display: string) => invoke<{ display: string; env: string | null }>("test_x11_display", { display }),
  setCloseToTray: (enabled: boolean, showLabel: string, quitLabel: string) =>
    invoke<boolean>("set_close_to_tray", { enabled, showLabel, quitLabel }),
  setStartMinimized: (enabled: boolean) => invoke<void>("set_start_minimized", { enabled }),
  /** Windows: color of the native window behind the page, now and at the next start */
  setWindowBackground: (dark: boolean) => invoke<void>("set_window_background", { dark }),
  /** true: closing the window / tray Quit emits quit-requested instead of quitting */
  setQuitConfirm: (enabled: boolean) => invoke<void>("set_quit_confirm", { enabled }),
  appQuit: () => invoke<void>("app_quit"),
  /** Shows, restores and focuses the main window (e.g. hidden in the tray) */
  appShow: () => invoke<void>("app_show"),
  /** Opens an empty tab window (label tab-N) that asks for its tab with the tab-window-ready event */
  tabWindowOpen: (contentProtected: boolean) => invoke<string>("tab_window_open", { protected: contentProtected }),
  /** Closes this tab window; the main window may pass the label of a tab window that never loaded */
  tabWindowClose: (label?: string) => invoke<void>("tab_window_close", { label: label ?? null }),
  /** Unminimizes and focuses one of this app's own windows (main or tab-<n>) */
  tabWindowFocus: (label: string) => invoke<void>("tab_window_focus", { label }),

  // Profiles and secrets (in the vault)
  profilesList: () => invoke<Profile[]>("profiles_list"),
  profileSave: (profile: ProfileInput, embeddedKey?: string | null) =>
    invoke<Profile>("profile_save", embeddedKey ? { profile, embeddedKey } : { profile }),
  /** One vault write for all; per item the new profile's id or why it was not saved */
  profilesImport: (items: ProfileImportItem[]) => invoke<({ Ok: string } | { Err: string })[]>("profiles_import", { items }),
  /** Moves the profile and its secrets to the vault trash */
  profileDelete: (id: string) => invoke<void>("profile_delete", { id }),
  /** Brings a deleted profile back from the trash with its secrets */
  profileRestore: (id: string) => invoke<Profile>("profile_restore", { id }),
  credentialsList: () => invoke<Credentials>("credentials_list"),
  /** `secret`: undefined keeps the saved password, "" deletes it */
  identitySave: (identity: Omit<Identity, "hasSecret">, secret?: string) =>
    invoke<Identity>("identity_save", { identity, secret: secret ?? null }),
  /** The profiles using it keep its login and password as their own */
  identityDelete: (id: string) => invoke<void>("identity_delete", { id }),
  /** Empty defaults remove the group's entry */
  groupDefaultsSet: (group: string, defaults: GroupDefaults) => invoke<void>("group_defaults_set", { group, defaults }),
  /** After a group rename (`to` = new path) or removal (`to` = "") */
  groupDefaultsMove: (from: string, to: string) => invoke<void>("group_defaults_move", { from, to }),
  /** Ids of deleted profiles still in the trash (restorable) */
  profileTrashIds: () => invoke<string[]>("profile_trash_ids"),
  trashEmpty: () => invoke<void>("trash_empty"),

  // Local activity history (encrypted with the vault key)
  scrollbackRead: () => invoke<string | null>("scrollback_read"),
  scrollbackWrite: (text: string | null) => invoke<void>("scrollback_write", { text }),
  historyGet: () => invoke<unknown[]>("history_get"),
  historyAppend: (events: object[]) => invoke<void>("history_append", { events }),
  /** Also deletes the file versions */
  historyClear: () => invoke<void>("history_clear"),
  // Clipboard history (device-local, encrypted with the vault key); newest first
  clipboardGet: () => invoke<ClipEntry[]>("clipboard_get"),
  /** Oldest first; a text already there moves to the top */
  clipboardAdd: (entries: ClipEntry[]) => invoke<ClipEntry[]>("clipboard_add", { entries }),
  clipboardEdit: (edit: ClipEdit) => invoke<ClipEntry[]>("clipboard_edit", { edit }),
  /** Whether a password manager marked the OS clipboard as concealed; rejects when that cannot be checked */
  clipboardConcealed: () => invoke<boolean>("clipboard_concealed"),
  // File versions (device-local, encrypted with the vault key)
  versionsPut: (version: FileVersionInput) => invoke<FileVersionMeta>("versions_put", { version }),
  versionsGet: (id: string) => invoke<FileVersion>("versions_get", { id }),
  /** Oldest first */
  versionsList: () => invoke<FileVersionMeta[]>("versions_list"),
  versionsClear: () => invoke<void>("versions_clear"),
  secretSet: (profileId: string, secret: string) => invoke<void>("secret_set", { profileId, secret }),
  secretClear: (profileId: string) => invoke<void>("secret_clear", { profileId }),
  secretImportSshKeyFile: (profileId: string, path: string) =>
    invoke<void>("secret_import_ssh_key_file", { profileId, path }),
  secretDeleteSshKey: (profileId: string) => invoke<void>("secret_delete_ssh_key", { profileId }),
  totpSet: (profileId: string, secret: string) => invoke<void>("totp_set", { profileId, secret }),
  totpClear: (profileId: string) => invoke<void>("totp_clear", { profileId }),
  proxySecretSet: (profileId: string, secret: string) => invoke<void>("proxy_secret_set", { profileId, secret }),
  proxySecretClear: (profileId: string) => invoke<void>("proxy_secret_clear", { profileId }),
  totpCode: (profileId: string) => invoke<TotpCode>("totp_code", { profileId }),

  // Terminals (local and SSH use the same registry)
  localShells: () => invoke<ShellInfo[]>("local_shells"),
  localOpen: (shell: string | null, cwd: string | null, cols: number, rows: number, onOutput: TermOutput) =>
    invoke<string>("local_open", { shell, cwd, cols, rows, onData: outputChannel(onOutput) }),
  /** This machine's name ("" if unknown): OSC 7 from another host is ssh run inside a local pane */
  localHostname: () => invoke<string>("local_hostname"),
  localFolderTarget: (path: string) => invoke<FolderTarget>("local_folder_target", { path }),
  /** OS-level CWD fallback for local terminals whose shell has not reported OSC 7 yet */
  localTermCwd: (termIds: string[]) => invoke<Record<string, string>>("local_term_cwd", { termIds }),
  /** Detects which requested CLI agent binaries exist in PATH */
  localDetectAgents: (binaries: string[]) => invoke<string[]>("local_detect_agents", { binaries }),
  /** Foreground process hint for local terminals (fallback for agents without OSC 7501) */
  localTermFgProc: (termIds: string[]) => invoke<Record<string, string>>("local_term_fg_proc", { termIds }),
  /** Whether local listening-port scanning is supported on this OS */
  localPortsSupported: () => invoke<boolean>("local_ports_supported"),
  /** Listening localhost TCP ports owned by each local terminal's shell or descendants */
  localListeningPorts: (termIds: string[]) => invoke<Record<string, number[]>>("local_listening_ports", { termIds }),
  /**
   * Git repository containing a local folder (absolute path; UNC paths give null).
   * distro: the WSL distro of a Linux path (an undetected one gives null).
   */
  /** counts false: ahead/behind are not counted (no process runs) and come back null */
  gitHead: (path: string, distro: string | null, counts = true) => invoke<GitHead | null>("git_head", { path, distro, counts }),
  /**
   * Uncommitted changes of the repository holding a folder (null outside one); runs git with repository commands off.
   * badge: for display, without the untracked files the user's git settings hide
   */
  gitChangeSummary: (path: string, distro: string | null, badge = false) =>
    invoke<GitChangeSummary | null>("git_change_summary", { path, distro, badge }),
  /** base: a full commit hash to compare against instead of HEAD (committed changes included) */
  gitChangedFiles: (path: string, distro: string | null, base: string | null = null) =>
    invoke<GitChangedFiles>("git_changed_files", { path, distro, base }),
  /** file, orig, base: as gitChangedFiles takes and lists them; staged: true=HEAD..index, false=index..worktree */
  gitFileDiff: (
    path: string,
    distro: string | null,
    file: string,
    orig: string | null,
    base: string | null = null,
    staged?: boolean,
  ) => invoke<GitFileDiff>("git_file_diff", { path, distro, file, orig, base, ...(staged !== undefined && { staged }) }),
  gitWorktrees: (path: string, distro: string | null) => invoke<GitWorktree[]>("git_worktrees", { path, distro }),
  /** New branch (or existing branch if `existing` is true) in a new worktree (<repo>-worktrees/<branch>); its folder */
  gitWorktreeAdd: (path: string, distro: string | null, branch: string, base: string | null, existing?: boolean) =>
    invoke<string>("git_worktree_add", { path, distro, branch, base, ...(existing !== undefined && { existing }) }),
  /** Removes a linked worktree; optionally forced and/or deletes the branch. A string: removed, but the branch could
   * not be deleted (the error) */
  gitWorktreeRemove: (path: string, distro: string | null, force?: boolean, deleteBranch?: boolean) =>
    invoke<string | null>("git_worktree_remove", {
      path,
      distro,
      ...(force !== undefined && { force }),
      ...(deleteBranch !== undefined && { deleteBranch }),
    }),
  /** Drops a prunable worktree (folder gone) of the repository holding path; worktree: as gitWorktrees lists it */
  gitWorktreePrune: (path: string, distro: string | null, worktree: string) =>
    invoke<void>("git_worktree_prune", { path, distro, worktree }),
  gitSnapshot: (path: string, distro: string | null) => invoke<GitSnapshot | null>("git_snapshot", { path, distro }),
  gitDiffStat: (path: string, distro: string | null, base: string) =>
    invoke<GitFileStat[] | null>("git_diff_stat", { path, distro, base }),
  gitBranches: (path: string, distro: string | null) => invoke<GitBranch[]>("git_branches", { path, distro }),
  gitCheckout: (path: string, distro: string | null, branch: string, create = false) =>
    invoke<void>("git_checkout", { path, distro, branch, create }),
  gitStage: (path: string, distro: string | null, files: string[]) =>
    invoke<void>("git_stage", { path, distro, files }),
  gitUnstage: (path: string, distro: string | null, files: string[]) =>
    invoke<void>("git_unstage", { path, distro, files }),
  /** orig: a staged rename's old path, restored from HEAD */
  gitDiscard: (path: string, distro: string | null, file: string, untracked: boolean, orig: string | null = null) =>
    invoke<void>("git_discard", { path, distro, file, untracked, orig }),
  gitCommit: (path: string, distro: string | null, message: string) =>
    invoke<string>("git_commit", { path, distro, message }),
  gitSync: (path: string, distro: string | null, op: "fetch" | "pull" | "push") =>
    invoke<string>("git_sync", { path, distro, op }),
  gitWatchRepos: (repos: { root: string; distro: string | null }[]) =>
    invoke<void>("git_watch_repos", { repos }),
  sshOpenShell: (connId: string, cols: number, rows: number, onOutput: TermOutput, log?: AutoLog) =>
    invoke<string>("ssh_open_shell", { connId, cols, rows, onData: outputChannel(onOutput), log }),
  termControl: (termId: string, control: TermControl) => invoke<void>("term_control", { termId, control }),
  termWrite: (termId: string, data: string) => writeInOrder(termId, data),
  termZmodemCancel: (termId: string, generation: number) => invoke<void>("term_zmodem_cancel", { termId, generation }),
  /** onProgress: bytes done and the file's size */
  termZmodem: (termId: string, path: string, upload: boolean, generation: number, onProgress: (p: [number, number]) => void) =>
    invoke<void>("term_zmodem", { termId, path, upload, generation, onProgress: new Channel(onProgress) }),
  termWriteRaw: (termId: string, data: number[]) => writeInOrder(termId, data),
  /**
   * Flow control: bytes processed by xterm (the local terminal pauses reading at 4 MiB of unacknowledged data).
   * generation: the attachment generation from termAttach (0 for a terminal opened in this window); stale ones are ignored.
   */
  termAck: (termId: string, bytes: number, generation = 0) => invoke<void>("term_ack", { termId, bytes, generation }),
  termResize: (termId: string, cols: number, rows: number) => invoke<void>("term_resize", { termId, cols, rows }),
  termClose: (termId: string) => {
    dropWaiting(termId, "err.term.closed");
    return invoke<void>("term_close", { termId });
  },
  /** Sends the open terminal's further output to this window (a tab moved here); the session stays open. Returns the ack generation. */
  termAttach: (termId: string, onOutput: TermOutput) => invoke<number>("term_attach", { termId, onData: outputChannel(onOutput) }),

  // SSH connection and host keys
  sshCancelAutoReconnects: () => invoke<void>("ssh_cancel_auto_reconnects"),
  sshConnect: (req: ConnectRequest) => invoke<ConnectResult>("ssh_connect", { req }),
  /** Writes the key seen in the last connection attempt to known_hosts; replace=true replaces a changed key */
  /** once: trust an unknown key until the app quits, without saving it */
  sshTrustHostKey: (host: string, port: number, fingerprint: string, replace: boolean, once = false) =>
    invoke<void>("ssh_trust_host_key", { host, port, fingerprint, replace, once }),
  sshDisconnect: (connId: string) => invoke<void>("ssh_disconnect", { connId }),
  /** Pings the server; a dead connection is closed as lost (ssh-closed) */
  sshProbe: (connId: string) => invoke<void>("ssh_probe", { connId }),
  /** needInteractive answers; the result is a ConnectResult again (connected, new question, authFailed …) */
  sshAuthRespond: (pendingId: string, responses: string[]) =>
    invoke<ConnectResult>("ssh_auth_respond", { pendingId, responses }),
  sshSignReply: (id: string, allow: boolean) => invoke<void>("ssh_sign_reply", { id, allow }),
  sshAuthCancel: (pendingId: string) => invoke<void>("ssh_auth_cancel", { pendingId }),

  knownHostsList: () => invoke<KnownHost[]>("known_hosts_list"),
  knownHostsRemove: (host: string, fingerprint: string) => invoke<void>("known_hosts_remove", { host, fingerprint }),

  /** Starts writing terminal output to a file (absolute path); plain=true strips ANSI color/control sequences */
  sessionLogStart: (termId: string, path: string, plain: boolean) =>
    invoke<number>("session_log_start", { termId, path, plain }),
  sessionLogStop: (termId: string) => invoke<void>("session_log_stop", { termId }),
  /** File of the terminal's active recording; null if it is not (or no longer) recording */
  sessionLogPath: (termId: string) => invoke<string | null>("session_log_path", { termId }),
  /** Folder of automatic session logs when none is set */
  sessionLogDefaultDir: () => invoke<string>("session_log_default_dir"),

  // Local file system (dual-pane file manager)
  fsHome: () => invoke<string>("fs_home"),
  fsUploadSize: (paths: string[]) => invoke<number>("fs_upload_size", { paths }),
  sftpAvailable: (connId: string, path: string) => invoke<number | null>("sftp_available", { connId, path }),
  fsList: (path: string, strict = false) => invoke<FileEntry[]>("fs_list", { path, ...(strict && { strict }) }),
  fsMkdir: (path: string) => invoke<void>("fs_mkdir", { path }),
  fsRename: (from: string, to: string) => invoke<void>("fs_rename", { from, to }),
  fsRemove: (path: string, recursive: boolean) => invoke<void>("fs_remove", { path, recursive }),
  /** End of a folder move: deletes the listed files, then the listed folders (parents first) that are empty; true once `path` is gone */
  fsRemoveMoved: (path: string, files: string[], dirs: string[]) => invoke<boolean>("fs_remove_moved", { path, files, dirs }),
  sftpRemoveMoved: (connId: string, path: string, files: string[], dirs: string[]) =>
    invoke<boolean>("sftp_remove_moved", { connId, path, files, dirs }),
  ftpRemoveMoved: (connId: string, path: string, files: string[], dirs: string[]) =>
    invoke<boolean>("ftp_remove_moved", { connId, path, files, dirs }),
  /** Recycle Bin / Trash; does not fall back to permanent deletion on failure */
  fsTrash: (paths: string[]) => invoke<void>("fs_trash", { paths }),
  /** Does not overwrite what exists at the target */
  fsCopy: (from: string, to: string, preserveLinks = false) => invoke<void>("fs_copy", { from, to, ...(preserveLinks && { preserveLinks }) }),
  fsReadText: (path: string) => invoke<string>("fs_read_text", { path }),
  /** Image preview: base64 of a local file up to 5 MiB (like sftpReadBytes) */
  fsReadBytes: (path: string) => invoke<string>("fs_read_bytes", { path }),
  fsWriteText: (path: string, content: string) => invoke<void>("fs_write_text", { path, content }),
  /** Pasted clipboard image (PNG/JPEG/GIF/WebP) as an owner-only temp file; returns its path */
  fsWriteTempImage: (data: ArrayBuffer) => invoke<string>("fs_write_temp_image", data),
  /** Opens the system file manager showing this local path */
  fsReveal: (path: string) => invoke<void>("fs_reveal", { path }),
  /** Opens the system file manager on a project folder reported by its shell (a WSL one through \\wsl.localhost) */
  folderReveal: (path: string, distro: string | null) => invoke<void>("folder_reveal", { path, distro }),
  /** Opens a terminal-clicked local path/folder with OS default handler (or configured editor for :line:col); reveals executables */
  fsOpenPath: (opts: {
    path: string;
    cwd?: string | null;
    distro?: string | null;
    revealOnly?: boolean;
    editor?: string | null;
    line?: number;
    col?: number;
  }) => invoke<{ action: "opened" | "revealed" | "editor"; resolved: string }>("fs_open_path", opts),
  /** Batch-validates candidate terminal paths without launching anything */
  fsStatPaths: (paths: string[], cwd?: string | null, distro?: string | null) =>
    invoke<Array<{ raw: string; exists: boolean; isDir: boolean; isExecutable: boolean; resolved: string | null }>>(
      "fs_stat_paths",
      { paths, cwd: cwd ?? null, distro: distro ?? null },
    ),

  // SFTP (one SFTP session per connection, opened on demand)
  sftpHome: (connId: string) => invoke<string>("sftp_home", { connId }),
  sftpList: (connId: string, path: string) => invoke<FileEntry[]>("sftp_list", { connId, path }),
  sftpMkdir: (connId: string, path: string) => invoke<void>("sftp_mkdir", { connId, path }),
  sftpRename: (connId: string, from: string, to: string) => invoke<void>("sftp_rename", { connId, from, to }),
  /** Stops a remove, chmod, chown or rename started with this `opId`: it fails with "err.sftp.cancelled" */
  opCancel: (id: string) => invoke<void>("op_cancel", { id }),
  sftpRemove: (connId: string, path: string, recursive: boolean, opId?: string) =>
    invoke<void>("sftp_remove", { connId, path, recursive, opId }),
  sftpChmod: (connId: string, path: string, mode: number, recursive?: boolean, opId?: string) =>
    invoke<void>("sftp_chmod", recursive ? { connId, path, mode, recursive, opId } : { connId, path, mode }),
  sftpChown: (connId: string, path: string, uid: number | null, gid: number | null, recursive = false, opId?: string) =>
    invoke<void>("sftp_chown", { connId, path, uid, gid, recursive, opId }),
  sftpReadlink: (connId: string, path: string) => invoke<string>("sftp_readlink", { connId, path }),
  /** Metadata of these paths; paths that cannot be read are left out */
  /** Paths that cannot be read are left out; strict: only those that do not exist, any other failure is an error */
  sftpStat: (connId: string, paths: string[], strict?: true) => invoke<FileEntry[]>("sftp_stat", { connId, paths, strict }),
  /** At most 5 MiB; error if larger */
  sftpReadText: (connId: string, path: string) => invoke<string>("sftp_read_text", { connId, path }),
  sftpWriteText: (connId: string, path: string, content: string, expectedBaseline?: string) =>
    invoke<void>(
      "sftp_write_text",
      expectedBaseline !== undefined ? { connId, path, content, expectedBaseline } : { connId, path, content },
    ),
  sftpWriteTextSudo: (connId: string, path: string, content: string, password: string | null) =>
    invoke<void>("sftp_write_text_sudo", { connId, path, content, password }),
  /** File or folder (recursive). Progress: transfer-progress event */
  /** resume: continues if the partial file (`.part`) is smaller than the source; the partial file is kept on error/pause */
  /** policy: rule for same-named files inside when the folder lands on an existing folder */
  sftpDownload: (connId: string, remotePath: string, localPath: string, transferId: string, resume = false, policy?: FolderPolicy, preserveLinks = false) =>
    invoke<void>("sftp_download", { connId, remotePath, localPath, transferId, resume, policy, ...(preserveLinks && { preserveLinks }) }),
  sftpUpload: (connId: string, localPath: string, remotePath: string, transferId: string, resume = false, policy?: FolderPolicy, preserveLinks = false) =>
    invoke<void>("sftp_upload", { connId, localPath, remotePath, transferId, resume, policy, ...(preserveLinks && { preserveLinks }) }),
  /** Server-to-server (Remote A -> Remote B) streaming copy through memory without writing to the local disk */
  sftpRemoteCopy: (
    srcConnId: string,
    srcPath: string,
    dstConnId: string,
    dstPath: string,
    transferId: string,
    resume = false,
    preserveLinks = false,
  ) => invoke<void>("sftp_remote_copy", { srcConnId, srcPath, dstConnId, dstPath, transferId, resume, ...(preserveLinks && { preserveLinks }) }),
  /** Stops and deletes the partial file; the transfer returns with "err.sftp.cancelled" */
  sftpDragPrepare: (id: string, names: string[]) => invoke<string>("sftp_drag_prepare", { id, names }),
  sftpDragStart: (id: string, names: string[]) => invoke<void>("sftp_drag_start", { id, names }),
  /** Windows: starts the drag at once; "dropped" on a plain folder, "fetching" once another drop target took the items
   * and will ask for them (onDragOutFetch) */
  dragOutStart: (id: string, names: string[]) => invoke<DirectDrag>("drag_out_start", { id, names }),
  /** KDE: starts a drag at once and returns the local folder it was dropped on; "unsupported" on every other desktop */
  dragOutDirect: () => invoke<DirectDrag>("drag_out_direct"),
  /** Answers onDragOutFetch with every dropped item (each folder before its contents), before they download into
   * the drag cache; false if the drop has ended and nothing should download */
  dragOutReady: (id: string, entries: DragOutEntry[]) => invoke<boolean>("drag_out_ready", { id, entries }),
  /** Every download of the drop ended: all done (ok), or one failed or was cancelled (also fails a pending fetch) */
  dragOutDone: (id: string, ok: boolean) => invoke<void>("drag_out_done", { id, ok }),
  transferCancel: (transferId: string) => invoke<void>("transfer_cancel", { transferId }),
  /** Stops, keeps the partial file for resuming; the transfer returns with "err.transfer.paused" */
  transferPause: (transferId: string) => invoke<void>("transfer_pause", { transferId }),
  /** Deletes the kept partial file of a paused/failed transfer; connId: reaches the remote one of a transfer from before a restart */
  transferDiscard: (transferId: string, connId?: string) => invoke<void>("transfer_discard", { transferId, connId }),
  /** Moves remote partial files to the new connId when the connection is renewed */
  /** After a restart: the server-side parts of transfer `transferId` are reached through this connection */
  transferAdopt: (transferId: string, connId: string) => invoke<void>("transfer_adopt", { transferId, connId }),
  transferRebindConn: (oldConnId: string, newConnId: string) =>
    invoke<void>("transfer_rebind_conn", { oldConnId, newConnId }),
  /** Shared speed limit per direction (bytes/s, 0 = unlimited), applied to running transfers immediately */
  transferSetLimits: (downloadBps: number, uploadBps: number) =>
    invoke<void>("transfer_set_limits", { downloadBps, uploadBps }),

  // Port forwarding
  forwardStart: (connId: string, spec: ForwardSpec) => invoke<string>("forward_start", { connId, spec }),
  forwardStop: (forwardId: string) => invoke<void>("forward_stop", { forwardId }),
  forwardList: () => invoke<ActiveForward[]>("forward_list"),

  // ~/.ssh/config, FileZilla, MobaXterm, PuTTY and WinSCP import (read only)
  sshConfigHosts: () => invoke<SshConfigHost[]>("ssh_config_hosts"),
  importFilezilla: (path?: string | null) => invoke<ImportResult>("import_filezilla", { path: path ?? null }),
  /** Without path, MobaXterm.ini or the registry is read automatically on Windows */
  importMobaxterm: (path: string | null, masterPassword?: string | null) =>
    invoke<ImportResult>("import_mobaxterm", { path, masterPassword: masterPassword ?? null }),
  importPutty: (path: string) => invoke<ImportResult>("import_putty", { path }),
  importWinscp: (path: string) => invoke<ImportResult>("import_winscp", { path }),

  // FTP / FTPS / FTPES file manager
  ftpConnect: (req: FtpConnectRequest) => invoke<string>("ftp_connect", { req }),
  /** Pins the FTPS/FTPES certificate (SHA-256 fingerprint) the user trusted for host:port */
  ftpTrustCert: (host: string, port: number, fingerprint: string) =>
    invoke<void>("ftp_trust_cert", { host, port, fingerprint }),
  ftpDisconnect: (connId: string) => invoke<void>("ftp_disconnect", { connId }),
  ftpHome: (connId: string) => invoke<string>("ftp_home", { connId }),
  ftpList: (connId: string, path: string) => invoke<FileEntry[]>("ftp_list", { connId, path }),
  ftpMkdir: (connId: string, path: string) => invoke<void>("ftp_mkdir", { connId, path }),
  ftpRename: (connId: string, from: string, to: string) => invoke<void>("ftp_rename", { connId, from, to }),
  ftpRemove: (connId: string, path: string, recursive: boolean, opId?: string) =>
    invoke<void>("ftp_remove", { connId, path, recursive, opId }),
  ftpReadText: (connId: string, path: string) => invoke<string>("ftp_read_text", { connId, path }),
  /** Image preview: base64 of a file up to 5 MiB (like sftpReadBytes) */
  ftpReadBytes: (connId: string, path: string) => invoke<string>("ftp_read_bytes", { connId, path }),
  ftpWriteText: (connId: string, path: string, content: string) =>
    invoke<void>("ftp_write_text", { connId, path, content }),
  /**
   * File or folder (recursive; policy applies to existing files inside the folder). Runs on a separate transfer connection.
   * resume: continues the kept part of the same source with REST/APPE (the whole file if the server refuses); a paused or
   * cut-off transfer keeps its part, transferDiscard deletes it
   */
  /** `parallel`: transfer sessions a folder transfer may use for its small files (one if not given) */
  ftpDownload: (
    connId: string,
    remotePath: string,
    localPath: string,
    transferId: string,
    policy: FtpConflict = "overwrite",
    resume = false,
    parallel?: number,
  ) => invoke<void>("ftp_download", { connId, remotePath, localPath, transferId, policy, resume, parallel }),
  ftpUpload: (
    connId: string,
    localPath: string,
    remotePath: string,
    transferId: string,
    policy: FtpConflict = "overwrite",
    resume = false,
    parallel?: number,
  ) => invoke<void>("ftp_upload", { connId, localPath, remotePath, transferId, policy, resume, parallel }),
  /** The transfer returns with "err.sftp.cancelled" and its partial file is deleted */
  ftpTransferCancel: (transferId: string) => invoke<void>("ftp_transfer_cancel", { transferId }),
  /** The transfer returns with "err.transfer.paused" and keeps its part for resuming */
  ftpTransferPause: (transferId: string) => invoke<void>("ftp_transfer_pause", { transferId }),
  /** SITE CHMOD; "err.ftp.chmodUnsupported" if the server doesn't support it */
  ftpChmod: (connId: string, path: string, mode: number) => invoke<void>("ftp_chmod", { connId, path, mode }),

  // S3 / S3-compatible object storage file manager
  s3Connect: (req: S3ConnectRequest) => invoke<S3ConnectResult>("s3_connect", { req }),
  s3Disconnect: (connId: string) => invoke<void>("s3_disconnect", { connId }),
  s3Home: (connId: string) => invoke<string>("s3_home", { connId }),
  s3List: (connId: string, path: string) => invoke<FileEntry[]>("s3_list", { connId, path }),
  s3Mkdir: (connId: string, path: string) => invoke<void>("s3_mkdir", { connId, path }),
  s3Delete: (connId: string, path: string, isDir: boolean, opId?: string) =>
    invoke<void>("s3_delete", { connId, path, isDir, opId }),
  s3Rename: (connId: string, from: string, to: string, isDir: boolean, opId?: string) =>
    invoke<void>("s3_rename", { connId, from, to, isDir, opId }),
  s3ReadText: (connId: string, path: string) => invoke<string>("s3_read_text", { connId, path }),
  /** Image preview: base64 of a file up to 5 MiB (like sftpReadBytes) */
  s3ReadBytes: (connId: string, path: string) => invoke<string>("s3_read_bytes", { connId, path }),
  s3WriteText: (connId: string, path: string, content: string) => invoke<void>("s3_write_text", { connId, path, content }),
  s3Download: (connId: string, remotePath: string, localPath: string, transferId: string) =>
    invoke<void>("s3_download", { connId, remotePath, localPath, transferId }),
  /** isNew: the folder was just listed without it, so the server is not asked for the metadata to keep */
  s3Upload: (connId: string, localPath: string, remotePath: string, transferId: string, isNew?: boolean) =>
    invoke<void>("s3_upload", { connId, localPath, remotePath, transferId, isNew }),

  // WebDAV / WebDAVS file manager
  webdavConnect: (req: WebDavConnectRequest) => invoke<WebDavConnectResult>("webdav_connect", { req }),
  webdavDisconnect: (connId: string) => invoke<void>("webdav_disconnect", { connId }),
  webdavHome: (connId: string) => invoke<string>("webdav_home", { connId }),
  webdavList: (connId: string, path: string) => invoke<{ entries: FileEntry[]; etags: Record<string, string>; skipped?: string[] }>("webdav_list", { connId, path }),
  webdavQuota: (connId: string, path: string) => invoke<{ available: number | null; used: number | null }>("webdav_quota", { connId, path }),
  webdavMkdir: (connId: string, path: string) => invoke<void>("webdav_mkdir", { connId, path }),
  webdavDelete: (connId: string, path: string, isDir: boolean) => invoke<void>("webdav_delete", { connId, path, isDir }),
  webdavRename: (connId: string, from: string, to: string, isDir: boolean) => invoke<void>("webdav_rename", { connId, from, to, isDir }),
  webdavReadText: (connId: string, path: string) => invoke<[string, string | null]>("webdav_read_text", { connId, path }),
  /** Image preview: base64 of a file up to 5 MiB (like sftpReadBytes) */
  webdavReadBytes: (connId: string, path: string) => invoke<string>("webdav_read_bytes", { connId, path }),
  webdavWriteText: (connId: string, path: string, content: string, etag?: string) =>
    invoke<string | null>("webdav_write_text", { connId, path, content, etag }),
  webdavDownload: (connId: string, remotePath: string, localPath: string, transferId: string) =>
    invoke<void>("webdav_download", { connId, remotePath, localPath, transferId }),
  webdavUpload: (connId: string, localPath: string, remotePath: string, transferId: string, etag?: string, retry?: boolean) =>
    invoke<void>("webdav_upload", { connId, localPath, remotePath, transferId, etag, retry }),
  /** Whether a stopped upload left an incomplete file at its target */
  webdavUploadLeft: (connId: string, remotePath: string, transferId: string) =>
    invoke<boolean>("webdav_upload_left", { connId, remotePath, transferId }),

  // SSH key generator and ssh-copy-id
  sshKeygen: (name: string, passphrase?: string | null, keyType: SshKeyType = "ed25519") =>
    invoke<GeneratedKey>("ssh_keygen", { name, keyType, passphrase: passphrase ?? null }),
  sshCopyId: (connId: string, pubKeyPath: string) => invoke<void>("ssh_copy_id", { connId, pubKeyPath }),

  // Serial port and Telnet sessions
  serialPorts: () => invoke<string[]>("serial_ports"),
  serialOpen: ({ port, baud, profileId: _profileId, view: _view, ...settings }: SerialTarget, onOutput: (data: Uint8Array) => void, log?: AutoLog) =>
    invoke<string>("serial_open", { port, baud, settings, onData: outputChannel(onOutput), ...(log ? { log } : {}) }),
  telnetOpen: (host: string, port: number, cols: number, rows: number, onOutput: TermOutput, log?: AutoLog, options?: Profile["telnet"]) =>
    invoke<string>("telnet_open", { host, port, screen: { cols, rows, options }, onData: outputChannel(onOutput), log }),

  // External URL opener (http/https only)
  openExternalUrl: (url: string) => invoke<void>("open_external_url", { url }),

  // Zero-Secret Agent Connection Broker (MCP + CLI)
  brokerStatus: () => invoke<BrokerStatus>("broker_status"),
  brokerSetEnabled: (enabled: boolean) => invoke<BrokerStatus>("broker_set_enabled", { enabled }),
  brokerSetPolicy: (defaultPolicy: AiAccessPolicy, jitAsk: boolean) =>
    invoke<BrokerStatus>("broker_set_policy", { defaultPolicy, jitAsk }),
  brokerApprove: (requestId: string, decision: ApprovalDecision) =>
    invoke<boolean>("broker_approve", { requestId, decision }),
  brokerKillAll: () => invoke<BrokerStatus>("broker_kill_all"),
  brokerRevokeLease: (profileId: string) => invoke<BrokerStatus>("broker_revoke_lease", { profileId }),
  brokerMcpConfig: () => invoke<BrokerMcpConfig>("broker_mcp_config"),

  // Pending CLI / protocol-handler launch requests (drained once unlocked)
  launchTake: () => invoke<LaunchRequest[]>("launch_take"),

  // SFTP image preview, remote search and archiving
  sftpReadBytes: (connId: string, path: string) => invoke<string>("sftp_read_bytes", { connId, path }),
  sshChecksum: (connId: string, remotePath: string, localPath: string) =>
    invoke<{ remote: string; local: string }>("ssh_checksum", { connId, remotePath, localPath }),
  ftpChecksum: (connId: string, remotePath: string, localPath: string) =>
    invoke<{ remote: string; local: string }>("ftp_checksum", { connId, remotePath, localPath }),
  /** Servers without SFTP: a folder's absolute path and its [name, is a folder] entries; null: the home folder */
  sshShellList: (connId: string, dir: string | null) =>
    invoke<{ dir: string; names: [string, boolean][] }>("ssh_shell_list", { connId, dir }),
  sshRemoteFind: (connId: string, dir: string, query: string) =>
    invoke<{ paths: string[]; truncated: boolean }>("ssh_remote_find", { connId, dir, query }),
  sshRemoteArchive: (connId: string, dir: string, names: string[], archiveName: string) =>
    invoke<void>("ssh_remote_archive", { connId, dir, names, archiveName }),
  sshRemoteExtract: (connId: string, archivePath: string, destDir: string) =>
    invoke<void>("ssh_remote_extract", { connId, archivePath, destDir }),

  // Server status (/proc read over an exec channel)
  localStats: (termIds: string[]) => invoke<LocalStats | null>("local_stats", { termIds }),
  /** ports: also the listening ports, which cost the server more than the rest */
  sshStats: (connId: string, ports: boolean) => invoke<ServerStats>("ssh_stats", { connId, ports }),
  sshListContainers: (connId: string) => invoke<ContainerInfo[]>("ssh_list_containers", { connId }),
  sshListServices: (connId: string) => invoke<ServiceInfo[]>("ssh_list_services", { connId }),

  // VNC remote desktop
  vncConnect: async (req: VncConnectRequest, onFrame: VncOutput) => {
    const { channel, connected } = vncChannel(onFrame);
    const res = await invoke<VncConnectResult>("vnc_connect", { req, onFrame: channel });
    if (res.status === "connected") connected(res.connId);
    return res;
  },
  vncDisconnect: (connId: string) => disconnectInOrder(connId, "vnc"),
  vncPointer: (connId: string, x: number, y: number, buttons: number) =>
    pointerInOrder(connId, "vnc_pointer", { x, y, buttons }),
  vncKey: (connId: string, keysym: number, down: boolean) => sendInOrder(connId, "vnc_key", { connId, keysym, down }),
  /** Presses and releases each key in turn */
  vncTypeKeys: (connId: string, keysyms: number[]) => sendInOrder(connId, "vnc_type_keys", { connId, keysyms }),
  vncSetClipboard: (connId: string, enabled: boolean) => invoke<void>("vnc_set_clipboard", { connId, enabled }),
  vncTrustCert: (host: string, port: number, fingerprint: string) => invoke<void>("vnc_trust_cert", { host, port, fingerprint }),
  vncClipboard: (connId: string, text: string) => invoke<void>("vnc_clipboard", { connId, text }),
  vncResize: (connId: string, width: number, height: number) => invoke<void>("vnc_resize", { connId, width, height }),
  /** lossless: once without JPEG, then the session's own quality again */
  vncRequestRefresh: (connId: string, full: boolean, lossless = false) =>
    invoke<void>("vnc_request_refresh", { connId, full, lossless }),
  vncSetOutputVisible: (connId: string, visible: boolean) => invoke<void>("vnc_set_output_visible", { connId, visible }),
  /** Like rdpSyncOsClipboard */
  vncSyncOsClipboard: (connId: string) => invoke<boolean>("vnc_sync_os_clipboard", { connId }),
  vncSetViewOnly: (connId: string, viewOnly: boolean) => sendInOrder(connId, "vnc_set_view_only", { connId, viewOnly }),
  /** Fixes the VNC image quality; null follows the link speed again */
  vncSetQuality: (connId: string, quality: VncStatsEvent["quality"] | null) =>
    invoke<void>("vnc_set_quality", { connId, quality }),
  vncAttach: (connId: string, onFrame: VncOutput) =>
    invoke<void>("vnc_attach", { connId, onFrame: vncChannel(onFrame, connId).channel }),

  // RDP remote desktop
  rdpConnect: (req: RdpConnectRequest, onFrame: (data: Uint8Array) => void) =>
    invoke<RdpConnectResult>("rdp_connect", { req, onFrame: outputChannel(onFrame) }),
  rdpTrustCert: (host: string, port: number, fingerprint: string) =>
    invoke<void>("rdp_trust_cert", { host, port, fingerprint }),
  rdpDisconnect: (connId: string) => disconnectInOrder(connId, "rdp"),
  rdpPointer: (connId: string, x: number, y: number, buttons: number, wheelDelta: number, wheelX?: number) =>
    pointerInOrder(connId, "rdp_pointer", { x, y, buttons, wheelDelta, ...(wheelX ? { wheelX } : {}) }),
  rdpKey: (connId: string, scancode: number, extended: boolean, down: boolean) =>
    sendInOrder(connId, "rdp_key", { connId, scancode, extended, down }),
  rdpUnicodeKey: (connId: string, ch: string, down: boolean) =>
    sendInOrder(connId, "rdp_unicode_key", { connId, ch, down }),
  rdpTypeText: (connId: string, text: string) => sendInOrder(connId, "rdp_type_text", { connId, text }),
  rdpTypeStoredSecret: (connId: string, profileId: string | null, host: string, port: number, username: string) =>
    invoke<boolean>("rdp_type_stored_secret", { connId, profileId, host, port, username }),
  rdpLockAndDisconnect: (connId: string) => sendInOrder(connId, "rdp_lock_and_disconnect", { connId }),
  rdpSyncLocks: (connId: string, scrollLock: boolean, numLock: boolean, capsLock: boolean) =>
    sendInOrder(connId, "rdp_sync_locks", { connId, scrollLock, numLock, capsLock }),
  rdpReleaseAll: (connId: string) => sendInOrder(connId, "rdp_release_all", { connId }),
  rdpResize: (connId: string, width: number, height: number, scaleFactor?: number) =>
    invoke<void>("rdp_resize", { connId, width, height, ...(scaleFactor !== undefined ? { scaleFactor } : {}) }),
  rdpSetMonitors: (connId: string, monitors: RdpMonitorInput[]) =>
    invoke<void>("rdp_set_monitors", { connId, monitors }),
  rdpClipboardSend: (connId: string, text: string) => invoke<void>("rdp_clipboard_send", { connId, text }),
  /** `leaving`: the user left the tab, text the server is already sending is still taken over for a moment */
  rdpSetClipboard: (connId: string, enabled: boolean, leaving?: boolean) =>
    invoke<void>("rdp_set_clipboard", { connId, enabled, leaving }),
  rdpSetAudioMuted: (connId: string, muted: boolean) => invoke<void>("rdp_set_audio_muted", { connId, muted }),
  rdpSetViewOnly: (connId: string, viewOnly: boolean) => sendInOrder(connId, "rdp_set_view_only", { connId, viewOnly }),
  rdpAttach: (connId: string, onFrame: (data: Uint8Array) => void) =>
    invoke<void>("rdp_attach", { connId, onFrame: outputChannel(onFrame) }),
  rdpRepaint: (connId: string) => invoke<void>("rdp_repaint", { connId }),
  rdpSetOutputVisible: (connId: string, visible: boolean) => invoke<void>("rdp_set_output_visible", { connId, visible }),
  rdpEmbeddedEngine: () => invoke<"FreeRDP 3" | "IronRDP">("rdp_embedded_engine"),
  rdpWsAttach: (connId: string) => invoke<DesktopWsEndpoint>("rdp_ws_attach", { connId }),
  rdpAddMirror: (
    connId: string,
    mirrorId: string,
    onFrame: (data: Uint8Array) => void,
    region?: ViewRegion,
  ) => {
    const drawn = rdpDrawn(connId, mirrorId);
    const channel = outputChannel((data) => {
      onFrame(data);
      drawn(data.byteLength);
    });
    return invoke<void>("rdp_add_mirror", { connId, mirrorId, ...(region ? { region } : {}), onFrame: channel });
  },
  rdpSetMainRegion: (connId: string, region?: ViewRegion) =>
    invoke<void>("rdp_set_main_region", { connId, ...(region ? { region } : {}) }),
  rdpRemoveMirror: (connId: string, mirrorId: string) => invoke<void>("rdp_remove_mirror", { connId, mirrorId }),
  rdpRepaintMirror: (connId: string, mirrorId: string) => invoke<void>("rdp_repaint_mirror", { connId, mirrorId }),
  desktopListMonitors: () => invoke<MonitorInfo[]>("desktop_list_monitors"),
  desktopFullscreenMonitor: (monitorIndex: number) => invoke<void>("desktop_fullscreen_monitor", { monitorIndex }),
  desktopOpenMonitorWindow: (opts: {
    connId: string;
    monitorIndex: number;
    x: number;
    y: number;
    width: number;
    height: number;
    offsetX: number;
    offsetY: number;
    viewW: number;
    viewH: number;
    protected: boolean;
    keyboardGrab: boolean;
    unicodeInput: boolean;
    viewOnly: boolean;
  }) => invoke<string>("desktop_open_monitor_window", opts),
  desktopCloseMonitorWindows: (connId: string) => invoke<void>("desktop_close_monitor_windows", { connId }),
  desktopSetKeyboardGrab: (grab: boolean) => invoke<void>("desktop_set_keyboard_grab", { grab }),
  desktopClipboardRead: () => invoke<string>("desktop_clipboard_read"),
  desktopClipboardReadImage: () => invoke<string | null>("desktop_clipboard_read_image"),
  desktopClipboardWrite: (text: string) => invoke<void>("desktop_clipboard_write", { text }),
  desktopClipboardWritePng: (dataBase64: string) => invoke<void>("desktop_clipboard_write_png", { dataBase64 }),
  desktopResolveCapturePath: (kind: "screenshot" | "recording", filename: string, customDir?: string) =>
    invoke<string>("desktop_resolve_capture_path", { kind, filename, ...(customDir ? { customDir } : {}) }),
  desktopSaveBytes: (path: string, dataBase64: string) => invoke<void>("desktop_save_bytes", { path, dataBase64 }),
  desktopRecordOpen: (path: string) => invoke<string>("desktop_record_open", { path }),
  desktopRecordWrite: (id: string, chunk: ArrayBuffer) =>
    invoke<void>("desktop_record_write", chunk, { headers: { "x-record-id": id } }),
  desktopRecordClose: (id: string) => invoke<void>("desktop_record_close", { id }),
  /** Announces the local clipboard text if it changed; true: it holds something that cannot be pasted there (image, files) */
  rdpSyncOsClipboard: (connId: string) => invoke<boolean>("rdp_sync_os_clipboard", { connId }),
  rdpRecordStart: (connId: string, path: string) => invoke<void>("rdp_record_start", { connId, path }),
  rdpRecordStop: (connId: string) => invoke<void>("rdp_record_stop", { connId }),
  wolWake: (mac: string, broadcast?: string, port?: number) =>
    invoke<void>("wol_wake", {
      mac,
      ...(broadcast !== undefined ? { broadcast } : {}),
      ...(port !== undefined ? { port } : {}),
    }),
  rdpNativeAvailable: () => invoke<string | null>("rdp_native_available"),
  rdpNativeLaunch: (req: RdpNativeLaunchRequest) => invoke<RdpNativeLaunchResult>("rdp_native_launch", { req }),

  /** Downloads a remote file to a temp folder and opens it in the local editor; uploads back on every save. editor null = system default */
  externalEditLocal: (path: string, editor: string | null) => invoke<void>("external_edit_local", { path, editor }),
  externalEditOpen: (connId: string, remotePath: string, editor: string | null, review?: true) =>
    invoke<string>("external_edit_open", { connId, remotePath, editor, ...(review && { review }) }),
  externalEditPreview: (editId: string) => invoke<ExternalEditPreview>("external_edit_preview", { editId }),
  externalEditSaveReview: (editId: string, draft: string) => invoke<void>("external_edit_save_review", { editId, draft }),
  /** A blocked auto edit (server copy changed, no text to diff): uploads the local copy anyway and resumes auto upload */
  externalEditOverwrite: (editId: string) => invoke<void>("external_edit_overwrite", { editId }),
  /** Stops watching and deletes the temp file */
  externalEditStop: (editId: string) => invoke<void>("external_edit_stop", { editId }),
};

export function grabDesktopKeyboard(onFailure: (e: unknown) => void): () => void {
  const kb = (navigator as { keyboard?: { lock: (keys: string[]) => Promise<void>; unlock: () => void } }).keyboard;
  let active = true;
  void api.desktopSetKeyboardGrab(true).catch(async (e) => {
    if (!active) return;
    try {
      if (!kb?.lock) throw e;
      await kb.lock(["AltLeft", "AltRight", "Tab", "MetaLeft", "MetaRight", "Escape", "F4"]);
    } catch {
      if (active) onFailure(e);
    }
  });
  return () => {
    active = false;
    void api.desktopSetKeyboardGrab(false).catch(() => {});
    kb?.unlock?.();
  };
}
