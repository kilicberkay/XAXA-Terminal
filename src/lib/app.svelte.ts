import { tick, untrack } from "svelte";
import { SvelteMap } from "svelte/reactivity";
import { ask as askDialog, save } from "@tauri-apps/plugin-dialog";
import { agentNotices, forgetTab, migrateAgentNotices, notifyDisconnect } from "./notify";
import {
  announceVaultUnlocked,
  api,
  onQuitRequested,
  onRdpCapabilities,
  SERIAL_DATA_BITS,
  SERIAL_DEFAULTS,
  SERIAL_FLOW_CONTROLS,
  SERIAL_PARITIES,
  SERIAL_STOP_BITS,
  type AutoLog,
  type ConnectRequest,
  type ConnectResult,
  type FtpClosedEvent,
  type ForwardSpec,
  type FtpConnectRequest,
  type HostKeyInfo,
  type Hop,
  type InteractivePrompt,
  type LaunchRequest,
  type MonitorInfo,
  type Profile,
  type ProfileColor,
  type Protocol,
  type RdpConnectRequest,
  type RdpMonitorInput,
  type RdpNativeFailedEvent,
  type RdpNativeLaunchRequest,
  type S3ConnectRequest,
  type SerialSettings,
  type SerialTarget,
  type SerialView,
  profileInput,
  SERIAL_LINE_ENDS,
  SERIAL_VIEW_DEFAULTS,
  type SessionLogErrorEvent,
  type ShellInfo,
  type Snippet,
  type SshClosedEvent,
  type SshWarningEvent,
  type SignRequest,
  type TermEchoEvent,
  type TermExitEvent,
  type TermOutput,
  type TlsCertInfo,
  type VncClosedEvent,
  type VncConnectRequest,
  type WebDavConnectRequest,
} from "./api";
import { tabWindow } from "./windowRole";
import { resolveProfile, setCredentials } from "./credentials.svelte";
import { cdLine, localCwd, OSC7_HOOK, unsafeForTerminal } from "./shell";
import { CONTROL_CHARS, fillSnippet, LEGACY_SNIPPETS_KEY, mergeSnippets, parseSnippets, RISKY_COMMAND, snippetVars } from "./snippets";
import { t as tr } from "./i18n.svelte";
import { projectDir } from "./projectContext";
import { dismiss, errorText, toast, toasts, UNDO_MS } from "./toast.svelte";
import { flushSettingsSave, settings } from "./settings.svelte";
import { adoptForwards, dropForwards, rebindForwards, sameForward, startForward, wantedForwards } from "./forwards.svelte";
import { clearTransferLog, dropConnTransfers, holdTransfers, pauseConnTransfers, pendingTransfers, readPending, rebindConnTransfers, restoreTransfer, saveTransferLog, transfers } from "./transfers.svelte";
import { externalEdits } from "./externalEdits.svelte";
import { commitSettingsChange, flushHistory, historyLocked, historyVaultOpened, record, recordSnippetChanges, resetHistory } from "./history.svelte";
import { resetVersions, versionsLocked, versionsVaultOpened } from "./versions.svelte";
import { clearPendingSecrets, clipboardLocked, flushClipboard } from "./clipboard.svelte";
import { canPause } from "../components/fm/capabilities";
import { bracketHost, formatProfileTarget, isFileProtocol, parseQuickConnectUri } from "./protocols";
import { guessRdpKeyboardLayout } from "./rdpScancodes";
import { applyReport, idleRecords, recordsAgent, type AgentState, type PaneAgent, type StatusRecords, type StatusReport } from "./agentStatus";

export type TabKind = "local" | "ssh" | "sftp" | "ftp" | "s3" | "webdav" | "telnet" | "forwards" | "serial" | "vnc" | "rdp";
export type Status = "connecting" | "connected" | "closed";

export interface Pane {
  id: string;
  /** When incremented, the pane opens a new shell in the same terminal (keeping history) */
  key: number;
  termId: string | null;
  exited: boolean;
  exitCode: number | null;
  /** The error that ended the session (a dropped line, a device pulled out) */
  exitReason?: string | null;
  /** A Telnet connection is being made */
  opening?: boolean;
  /** The Telnet server echoes the input itself, or hides a password: the local echo pauses */
  serverEcho?: boolean;
  /** Whether it takes part in broadcast input */
  joined: boolean;
  /** What the pane is joined as (paneKey): the server the user joined by hand, or "ok:" + one that is not production */
  joinedAs?: string;
  /** Folder the shell reported via OSC 7 (SSH only); null if not received yet */
  cwd: string | null;
  /** Folder a local shell reported (OSC 7 or 9;9) or the one it is opened in (session restore, "New tab in this folder") */
  localCwd?: string | null;
  /** Host of an OSC 7 from another machine (ssh run inside a local pane): the pane is grouped under that host */
  remoteHost?: string | null;
  /** OSC 7 host a WSL shell reported first, taken as its distro's own name (not saved; reset when a new shell opens) */
  cwdHost?: string | null;
  /**
   * Whether localCwd is still the shell's folder (not saved; reset when a new shell opens): "reported" the shell reports
   * its folder; "unsure" a line was submitted in a shell that never reported (zsh, pwsh: it may have run cd); null it
   * has just opened there
   */
  cwdState?: "reported" | "unsure" | null;
  /** Whether output is being recorded to a file */
  logging: boolean;
  /** The recording's file (shown in the badge tooltip) */
  logPath?: string | null;
  /** The recording's id from session_log_start; null for an automatic one (its id is not sent to the UI) */
  logId?: number | null;
  /** A recording the user started: it goes on in a new file (named after this one) when the pane's shell opens again */
  manualLog?: { path: string; plain: boolean } | null;
  /** When incremented, the pane's search bar opens/focuses */
  searchSeq: number;
  /** The pane's own source; otherwise the tab's source (tab shell, tab connection, serial port) */
  source?: PaneSource | null;
  /** An SSH connection is being set up for the pane: the shell opens when it finishes */
  connecting?: boolean;
  /** Window title the program set (OSC 0/2) */
  termTitle?: string | null;
  /** Name given by the user (pane header) */
  name?: string | null;
  /** Progress the program reports with OSC 9;4 (1 normal, 2 error, 3 indeterminate, 4 paused); null when cleared */
  progress?: { state: 1 | 2 | 3 | 4; value: number } | null;
  /** AI agent status (OSC 7501 or fallback signals); never saved with the session */
  agent?: PaneAgent | null;
  /** Claude Code ran in this local pane when the session was saved: the pane menu offers to resume it (never run by itself) */
  resumeAgent?: "claude-code" | null;
  /** Agent notifications are off for this pane (Projects view menu); saved with the session */
  muted?: boolean;
  /** Pane had agent activity/completion while not focused; cleared when focused (not saved) */
  unread?: boolean;
}

/** Different sources in the same grid: a local shell or another server in any tab */
export type PaneSource =
  | { kind: "local"; shell: string | null; title: string }
  | { kind: "ssh"; connId: string; profileId: string; title: string }
  | { kind: "telnet"; host: string; port: number; profileId: string; title: string };

/** What to open in the pane (the user's choice); becomes a PaneSource once connected */
export type LaunchTarget =
  | { kind: "local"; shell: ShellInfo | null }
  | { kind: "ssh"; profile: Profile }
  | { kind: "telnet"; profile: Profile };

/** Automatic reconnect state */
export interface Reconnect {
  attempt: number;
  /** Time of the next attempt (ms); null: an attempt is running or waiting for the network */
  at: number | null;
  offline: boolean;
}

export interface Tab {
  projectSpace?: boolean;
  id: string;
  kind: TabKind;
  title: string;
  /** local shell path (null: default) */
  shell: string | null;
  /** reconnect request for ssh/sftp; secret is always null */
  req: ConnectRequest | null;
  connId: string | null;
  connecting: boolean;
  panes: Pane[];
  layout: Layout;
  focusedPane: string;
  sidePanel: boolean;
  /** Folder the file panel of that connection should show once (a clicked path); the panel clears it */
  panelGoTo?: { connId: string; path: string } | null;
  /** Whether the file panel follows the terminal's folder */
  follow: boolean;
  /** Whether to show the "Save this session" offer for a quick connection */
  offerSave: boolean;
  reconnect: Reconnect | null;
  /** Whether the terminal bell rang in a background tab */
  bell?: boolean;
  /** Serial port tab: device path, baud rate and line settings */
  serial?: SerialTarget | null;
  /** Telnet tab: target host and port; profileId when opened from a profile (automatic logging) */
  telnet?: { host: string; port: number; profileId?: string } | null;
  /** FTP/FTPS/FTPES reconnect request; secret is always null */
  ftpReq?: FtpConnectRequest | null;
  /** S3 / S3-compatible reconnect request; secret is always null */
  s3Req?: S3ConnectRequest | null;
  /** WebDAV / WebDAVS reconnect request; secret is always null */
  webdavReq?: WebDavConnectRequest | null;
  /** VNC reconnect request; secret is always null */
  vncReq?: VncConnectRequest | null;
  /** RDP reconnect request; secret is always null */
  rdpReq?: RdpConnectRequest | null;
  /** RDP: the session was started with the local monitor layout (servers without Display Control keep it) */
  rdpConnectMonitors?: boolean;
  /** VNC/RDP desktop metadata returned on connect */
  vncMeta?: { width: number; height: number; name: string; viewOnly?: boolean } | null;
  /** Pane shown alone temporarily (Ctrl+Shift+Z) */
  zoomed?: string | null;
  /** Column and row ratios (grid fr); equal if missing */
  sizes?: { cols: number[]; rows: number[] } | null;
  /** The file manager's last folders: panels return here after reconnecting */
  fmPaths?: { local?: string; remote?: string };
  /** Renamed by the user: the title is saved with the session */
  renamed?: boolean;
  pinned?: boolean;
  /** Name the tab was opened with: the title goes back to it when the user clears the name */
  autoTitle?: string;
  /** Tab color chosen for this tab only (otherwise the profile's color) */
  color?: ProfileColor | null;
  /** SFTP/FTP: why the connection last dropped or failed (shown on the disconnected screen) */
  lastError?: string | null;
  /** Agent notifications are off for this tab (Projects view menu); not saved */
  muted?: boolean;
  /** Reopened from the saved session and never connected yet; "kept": its server could not be reached (see keepsFailed) */
  restored?: "connecting" | "kept";
  /** Remote desktop switches the user changed in the toolbar: they outlive a reconnect with the profile's settings */
  desktopOverrides?: { viewOnly?: boolean; clipboard?: boolean; vncQuality?: "auto" | "lossless" | "high" | "low" };
  /** The server ended the session on purpose (signed out, time limit, another connection): no automatic reconnect */
  sessionEnded?: boolean;
}

/** Pane grid. main: the first pane fills the whole left column, the others stack on the right (cols = 2) */
export interface Layout {
  cols: number;
  rows: number;
  main?: boolean;
}

export interface Connection {
  label: string;
  profileId: string | null;
  status: Status;
  /** Negotiated SSH key exchange (e.g. mlkem768x25519-sha256) */
  kex?: string;
  /** Server and login the connection was made to (see connAddress) */
  address?: string;
}

/** Hybrid ML-KEM / Streamlined NTRU Prime key exchanges protect recorded traffic against a future quantum computer */
export const postQuantumKex = (kex: string): boolean => /^(mlkem|sntrup)/.test(kex);

const RECENT_KEY = "xaxa.recent";

/** If localStorage is full/restricted, don't break the error flow (opening tabs, the save timer): the value just isn't stored */
export function readStore(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
/** False if it could not be stored (storage full or restricted) */
export function writeStore(key: string, value: string | null): boolean {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}
const FOLLOW_KEY = "xaxa.follow";
export const MAX_PANES = 9;
/** Max panes in a single row (side by side or stacked); more switch to a grid */
const MAX_LINE = 4;

export const capacity = (l: Layout): number => (l.main ? l.rows + 1 : l.cols * l.rows);

/** Preset layouts in the layout picker */
export const LAYOUTS: Layout[] = [
  { cols: 1, rows: 1 },
  { cols: 2, rows: 1 },
  { cols: 1, rows: 2 },
  { cols: 3, rows: 1 },
  { cols: 2, rows: 2 },
  { cols: 2, rows: 2, main: true },
  { cols: 2, rows: 3, main: true },
  { cols: 3, rows: 2 },
  { cols: 3, rows: 3 },
];

export const sameLayout = (a: Layout, b: Layout): boolean => a.cols === b.cols && a.rows === b.rows && !a.main === !b.main;

/** Validates a layout coming from outside (session record) */
function validLayout(v: unknown): Layout | null {
  if (!v || typeof v !== "object") return null;
  const { cols, rows, main } = v as Record<string, unknown>;
  const ok = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= MAX_LINE;
  if (!ok(cols) || !ok(rows) || (main !== undefined && typeof main !== "boolean")) return null;
  const l: Layout = main ? { cols, rows, main } : { cols, rows };
  if (main && (cols !== 2 || rows < 2)) return null;
  return capacity(l) <= MAX_PANES ? l : null;
}

/** Layout picked by pane count once the grid is full */
const gridFor = (n: number): Layout =>
  n <= 3 ? { cols: 2, rows: 2, main: true } : n <= 4 ? { cols: 2, rows: 2 } : n <= 6 ? { cols: 3, rows: 2 } : { cols: 3, rows: 3 };

/** When a pane closes, the empty last row/column is dropped */
function shrink(l: Layout, n: number): Layout {
  if (n <= 1) return { cols: 1, rows: 1 };
  if (l.main && n <= l.rows) return l.rows > 2 ? shrink({ ...l, rows: l.rows - 1 }, n) : { cols: 2, rows: 1 };
  if (l.main) return l;
  if (l.rows === 1) return { cols: n, rows: 1 };
  if (l.cols === 1) return { cols: 1, rows: n };
  return n <= l.cols * (l.rows - 1) ? shrink({ ...l, rows: l.rows - 1 }, n) : l;
}

function loadRecent(): string[] {
  try {
    const v = JSON.parse(readStore(RECENT_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

const SIDEBAR_OPEN_KEY = "xaxa.sidebarOpen";
const SIDEBAR_VIEW_KEY = "xaxa.sidebarView";
export type SidebarView = "connections" | "projects";

/** loading: waiting for status; setup: no vault (first run); locked/unlocked */
export type VaultMode = "loading" | "setup" | "locked" | "unlocked";

export const app = $state({
  vault: "loading" as VaultMode,
  /** Error text if vaultStatus failed (shown on the lock screen) */
  vaultError: null as string | null,
  /** vaultError is about the chosen vault folder not being there (e.g. a drive that is not mounted) */
  vaultFolderMissing: false,
  /** There are old unencrypted profiles to move into the vault */
  legacyProfiles: false,
  profiles: [] as Profile[],
  /** The session list shows loading until the first load after unlock, and an error with Retry if it failed */
  profilesStatus: "loading" as "loading" | "ready" | "error",
  snippets: [] as Snippet[],
  shells: [] as ShellInfo[],
  /** Creation order: content is drawn in this order so DOM nodes don't move */
  tabs: [] as Tab[],
  /** Order of all sessions, including those grouped under Projects */
  order: [] as string[],
  activeId: null as string | null,
  connections: {} as Record<string, Connection>,
  multiExec: false,
  sidebarOpen: readStore(SIDEBAR_OPEN_KEY) !== "0",
  sidebarView: (readStore(SIDEBAR_VIEW_KEY) === "projects" ? "projects" : "connections") as SidebarView,
  settingsOpen: false,
  /** Opened from the palette too; their dialogs are rendered once in App.svelte */
  paletteOpen: false,
  sshImportOpen: false,
  knownHostsOpen: false,
  /** Profile editor: if profile is null, a new session (can be prefilled with draft) */
  // tabId: tab that opened the dialog; the dialog closes when that tab closes (SVE-02)
  editor: null as {
    profile: Profile | null;
    draft?: Partial<Profile>;
    onSaved?: (p: Profile) => void;
    tabId?: string;
    /** Unsaved form kept through a vault lock (ProfileDialog's own state, no secrets); restored on reopen */
    form?: object;
  } | null,
  recent: loadRecent(),
  /** When incremented, the active tab's focused terminal takes back keyboard focus (e.g. after a tab closes) */
  focusSeq: 0,
  /** Tab whose rename field opens in the tab bar (command palette) */
  renameId: null as string | null,
});

/** Terminal modes that change how input is encoded */
export interface InputModes {
  bracketedPaste: boolean;
  appCursor: boolean;
}

/** Terminal actions of panes (for the command palette); registered by TerminalPane */
export const paneActions = new Map<
  string,
  {
    clear(): void;
    reset(): void;
    /** Scrolls to the previous (-1) or next (1) shell prompt (OSC 133); false without command marks */
    jumpCommand(dir: -1 | 1): boolean;
    copyLastOutput(): void;
    hasCommands(): boolean;
    /** Terminal text so far (after the output xterm still has queued), replayed when the pane moves to another window */
    text(): Promise<string>;
    /** What the pane's program asked for, so broadcast input reaches it in its own encoding */
    modes?(): InputModes;
    recentText?(): string;
    /** Pastes text as a user paste would (multi-line and risky-paste confirmations, escape sequences removed) */
    paste?(text: string): void;
    /** Takes the terminal's output back after a failed move to another window */
    reattach(): Promise<void>;
  }
>();

let seq = 0;
const uid = () => String(++seq);

// ---- Vault ----

let focusBeforeLock: Element | null = null;
let vaultGen = 0;

// ---- Remember on this device (OS keychain) ----

const REMEMBER_KEY = "xaxa.vaultRemembered";
/** UI state; the key itself lives only in the OS keychain */
export const remember = $state({
  on: readStore(REMEMBER_KEY) === "1",
  /** If the vault was locked in this session, keychain unlock is off: the master password is required (the backend rejects too) */
  lockedInSession: false,
});

addEventListener("storage", (e) => {
  if (e.key === REMEMBER_KEY) remember.on = e.newValue === "1";
});

export function setRememberFlag(on: boolean): void {
  remember.on = on;
  writeStore(REMEMBER_KEY, on ? "1" : null);
}

/** Writes/deletes the unlocked vault's key in the keychain; errors are thrown to the caller */
export async function setRemember(on: boolean): Promise<void> {
  await api.vaultRemember(on);
  setRememberFlag(on);
}

/** Tries to unlock with the keychain; the flag is cleared if the key is missing/invalid. true on success. */
export async function unlockRemembered(): Promise<boolean> {
  try {
    await api.vaultUnlockRemembered();
  } catch (e) {
    const msg = typeof e === "string" ? e : "";
    if (msg.startsWith("err.vault.rememberMissing") || msg.startsWith("err.vault.rememberStale")) setRememberFlag(false);
    toast(errorText(e), "error");
    return false;
  }
  await vaultOpened();
  return true;
}

let quitListening: Promise<unknown> | null = null;

export async function initVault(): Promise<void> {
  // Until the listener is up the backend quits without asking: a frontend that failed to load never blocks closing.
  // Tab windows leave quitting to the main window (they report their sessions to it, see otherWindows).
  if (!tabWindow) quitListening ??= onQuitRequested(() => void requestQuit())
    .then((unlisten) =>
      api.setQuitConfirm(true).catch((e: unknown) => {
        unlisten(); // the next initVault listens again: no second listener
        throw e;
      }),
    )
    .catch((e) => {
      quitListening = null;
      console.error("Failed to set up quit confirmation", e);
    });
  app.vaultError = null;
  app.vaultFolderMissing = false;
  try {
    const s = await api.vaultStatus();
    app.legacyProfiles = s.legacyProfiles;
    if (!s.exists) app.vault = "setup";
    else if (!s.unlocked) {
      app.vault = "locked";
      // Automatic only at app startup: after a manual/automatic lock the user unlocks with the button
      if (remember.on && !remember.lockedInSession) await unlockRemembered();
    } else await vaultOpened();
  } catch (e) {
    app.vaultError = errorText(e);
    app.vaultFolderMissing = String(e).startsWith("err.vault.folderMissing");
  }
}

/** The vault was unlocked (setup or unlock): vault data is read again */
export async function vaultOpened(): Promise<void> {
  const gen = vaultGen;
  app.vault = "unlocked";
  announceVaultUnlocked().catch(() => {}); // other windows follow (tabWindows.svelte.ts)
  app.legacyProfiles = false;
  holdTransfers(false);
  if (lockedEditor) app.editor = lockedEditor;
  lockedEditor = null;
  // Return to where the user was before locking (e.g. terminal)
  const el = focusBeforeLock;
  focusBeforeLock = null;
  if (el instanceof HTMLElement) void tick().then(() => el.isConnected && el.focus());
  // Which vault is open: history kept over a lock from elsewhere is written only to the same one
  const vault = api.vaultStatus().catch(() => null);
  vault.then(
    // No status in the answer (e.g. a mocked IPC) counts as unknown, like an error
    (s) => {
      if (gen !== vaultGen) return;
      historyVaultOpened(s?.id ?? null);
      versionsVaultOpened(s?.id ?? null);
    },
    () => {
      if (gen !== vaultGen) return;
      historyVaultOpened(null);
      versionsVaultOpened(null);
    },
  );
  const [profilesOk] = await Promise.all([loadProfiles(), loadSnippets()]);
  if (gen !== vaultGen || app.vault !== "unlocked") return;
  // A tab window only holds tabs moved into it: it neither restores nor saves the session
  if (tabWindow) return;
  // Restoring without the profiles would drop every saved connection tab: the next load that works (Retry) starts it
  if (profilesOk) restoreAfterUnlock(gen, vault);
  else restoreWaitsGen = gen;
}

/** vaultGen of the unlock whose restore waits for a profile load that works (see loadProfiles) */
let restoreWaitsGen: number | null = null;

function restoreAfterUnlock(gen: number, vault: Promise<{ id?: string | null } | null>): void {
  void Promise.all([restoreSession(), vault]).then(([, status]) => {
    if (status?.id && gen === vaultGen && session.restored) return restoreQueue(status.id, gen);
  }).catch((e) => toast(errorText(e), "error"));
  void drainLaunchRequests();
}

/** Silently reloads profiles and snippets after an external sync tool updated vault.xaxa */
export async function reloadVaultData(): Promise<void> {
  if (app.vault !== "unlocked") return;
  await Promise.all([loadProfiles(), loadSnippets()]);
}

/** Before this window does something that may lock the vault: pending deletes run, history is written */
export async function settleBeforeLock(recordLock = false): Promise<void> {
  await flushSettingsSave();
  if (recordLock) {
    commitSettingsChange();
    record("vault.lock", "");
  }
  await Promise.all([...beforeLock].map((f) => f()));
  await persistNow();
}

/** Writes what is still pending (lock or quit): scrollback, the session record, history and the clipboard */
async function persistNow(): Promise<void> {
  // Lost scrollback must not keep the vault from locking or the app from quitting
  await saveScrollback().catch((e) => toast(errorText(e), "error"));
  flushSession(); // the debounced save may not have run yet
  saveQueue();
  saveTransferLog();
  commitSettingsChange(); // record() drops events once the vault is locked
  await Promise.all([flushHistory(), flushClipboard(), clearPendingSecrets()]);
}

/** Saving before a lock may take this long (a stalled network drive never answers); the vault locks anyway */
const LOCK_SETTLE_MS = 5000;
let locking = false;

export function lockVault(): void {
  if (app.vault !== "unlocked" || locking) return;
  locking = true;
  const gen = vaultGen;
  let limit: ReturnType<typeof setTimeout>;
  void Promise.race([settleBeforeLock(true), new Promise<void>((r) => (limit = setTimeout(r, LOCK_SETTLE_MS)))])
    .catch((e) => console.error("Saving before the lock failed", e))
    .then(async () => {
      clearTimeout(limit);
      // Locked elsewhere meanwhile: by now the user may have opened it again
      if (gen !== vaultGen) return;
      await api.vaultLock();
      vaultLocked();
    })
    .catch((e) => toast(tr("session.lockFailed", { error: errorText(e) }), "error"))
    .finally(() => (locking = false));
}

/** Profile editor closed by a lock: reopened after unlock with its unsaved form (keepEditorForm) */
let lockedEditor: typeof app.editor = null;

/**
 * Opens the profile editor for a request that can arrive while one is open (toast, link, quick connect). The open form
 * stays: the dialog would ignore the new session but take over what its save does.
 */
function openEditor(editor: NonNullable<typeof app.editor>): void {
  if (app.editor) toast(tr("profile.editorBusy", { name: editor.profile?.name ?? editor.draft?.name ?? "" }), "info");
  else app.editor = editor;
}

/** ProfileDialog hands over its form when a lock closes it (the dialog would show vault data over the lock screen) */
export function keepEditorForm(form: object): void {
  if (lockedEditor) lockedEditor.form = form;
}

/** A save that was in flight when a lock closed the editor succeeded: nothing is left to reopen after unlock */
export function dropLockedEditor(): void {
  lockedEditor = null;
}

/** After the vault-locked event or a manual lock */
export function vaultLocked(): void {
  if (app.vault !== "unlocked") return;
  saveQueue(); // not possible any more once it is locked
  vaultGen++;
  focusBeforeLock = document.activeElement;
  app.vault = "locked";
  previousOutput.clear();
  holdTransfers(true);
  remember.lockedInSession = true;
  // Don't keep vault contents in UI memory while locked either; reloaded on unlock
  app.profiles = [];
  setCredentials(null);
  app.profilesStatus = "loading";
  app.snippets = [];
  historyLocked();
  versionsLocked();
  clipboardLocked();
  lockedEditor = app.editor;
  app.editor = null;
  app.settingsOpen = false;
  cancelPrompts();
}

/** Cancels open/queued connection prompts: they must not open on top of the lock or setup screen and show info */
function cancelPrompts(): void {
  const pending = [...(prompt.current ? [prompt.current] : []), ...promptQueue.splice(0)];
  prompt.current = null;
  for (const p of pending) p.resolve(null);
}

/** No vault is open (locked, or deleted and not set up again): the backend rejects connections and transfers */
export const vaultClosed = (): boolean => app.vault === "locked" || app.vault === "setup";

/**
 * Deletes the vault and its contents; errors are thrown to the caller. The backend ends every live session (they belong
 * to the old vault's owner), so all tabs close too.
 */
export async function resetVault(): Promise<void> {
  await api.vaultReset();
  vaultWasReset();
}

/** The clean-up of every window after a reset: a tab or session record left here would come back in the next owner's vault */
export function vaultWasReset(): void {
  if (queueKey) writeStore(queueKey, null);
  queueKey = null;
  deferredTransfers = [];
  for (const id of [...app.order]) closeTab(id, false);
  clearPendingSessionSave();
  lastScheduled = "";
  lastSaved = null;
  writeStore(SESSION_KEY, null);
  previousOutput.clear();
  restoreProgress = newRestoreProgress();
  session.restored = false;
  setRememberFlag(false);
  vaultGen++;
  app.profiles = [];
  setCredentials(null);
  app.snippets = [];
  app.recent = [];
  writeStore(RECENT_KEY, null);
  closedTabs.length = 0;
  resetHistory();
  resetVersions();
  clearTransferLog();
  agentNotices.clear();
  workspaces.splice(0);
  writeStore(WORKSPACES_KEY, null);
  clipboardLocked();
  app.settingsOpen = false;
  app.editor = null;
  lockedEditor = null;
  strandedEditors.length = 0;
  app.legacyProfiles = false;
  holdTransfers(true);
  cancelPrompts();
  app.vault = "setup";
}

// ---- Saved snippets ----

export async function loadSnippets(): Promise<void> {
  const gen = vaultGen;
  try {
    const snippets = await api.snippetsGet();
    if (gen !== vaultGen) return;
    app.snippets = snippets;
  } catch (e) {
    if (gen !== vaultGen) return;
    app.snippets = [];
    toast(tr("session.snippetsLoadFailed", { error: errorText(e) }), "error");
    return;
  }
  // One-time migration: the old version's localStorage record is added to the vault and deleted
  const legacy = readStore(LEGACY_SNIPPETS_KEY);
  if (legacy !== null && (await saveSnippets(mergeSnippets(app.snippets, parseSnippets(legacy)))))
    writeStore(LEGACY_SNIPPETS_KEY, null);
}

export async function saveSnippets(next: Snippet[]): Promise<boolean> {
  const gen = vaultGen;
  try {
    const base = app.snippets;
    const saved = await api.snippetsSet(next, base);
    if (gen !== vaultGen) return false;
    recordSnippetChanges(base, next);
    app.snippets = saved;
    return true;
  } catch (e) {
    if (gen !== vaultGen) return false;
    toast(tr("session.snippetsSaveFailed", { error: errorText(e) }), "error");
    return false;
  }
}

// ---- Profiles and shells ----

export async function loadProfiles(): Promise<boolean> {
  const gen = vaultGen;
  try {
    const [profiles, credentials] = await Promise.all([api.profilesList(), api.credentialsList()]);
    if (gen !== vaultGen) return false;
    app.profiles = profiles;
    setCredentials(credentials);
    app.profilesStatus = "ready";
    if (restoreWaitsGen === gen) {
      restoreWaitsGen = null;
      restoreAfterUnlock(gen, api.vaultStatus().catch(() => null));
    }
    return true;
  } catch (e) {
    if (gen !== vaultGen) return false;
    app.profiles = [];
    setCredentials(null);
    app.profilesStatus = "error";
    toast(tr("session.profilesLoadFailed", { error: errorText(e) }), "error");
    return false;
  }
}

/** Restore waits for the shell list: the default shell and WSL names must not resolve against an empty list */
let shellsLoaded: Promise<void> = Promise.resolve();

export function loadShells(): Promise<void> {
  shellsLoaded = (async () => {
    try {
      app.shells = await api.localShells();
    } catch (e) {
      app.shells = [];
      toast(tr("session.shellsLoadFailed", { error: errorText(e) }), "error");
    }
  })();
  return shellsLoaded;
}

function touchRecent(id: string): void {
  app.recent = [id, ...app.recent.filter((x) => x !== id)].slice(0, 8);
  writeStore(RECENT_KEY, JSON.stringify(app.recent));
}

/** Deferred work that must finish before the app quits (e.g. deletes still waiting for Undo) */
export const beforeQuit = new Set<() => Promise<unknown>>();
/** Deferred vault work that must finish before this window locks the vault (deletes still waiting for Undo) */
export const beforeLock = new Set<() => Promise<unknown>>();

export function forgetRecent(id: string): void {
  app.recent = app.recent.filter((x) => x !== id);
  writeStore(RECENT_KEY, JSON.stringify(app.recent));
}

/** Empties the recent list; the returned undo brings the cleared entries back after any opened meanwhile */
export function clearRecent(): () => void {
  const cleared = app.recent;
  app.recent = [];
  writeStore(RECENT_KEY, "[]");
  return () => {
    app.recent = [...app.recent, ...cleared.filter((id) => !app.recent.includes(id))].slice(0, 8);
    writeStore(RECENT_KEY, JSON.stringify(app.recent));
  };
}

// ---- Tabs ----

const newPane = (joined = !app.multiExec): Pane => ({
  id: uid(),
  key: 0,
  termId: null,
  exited: false,
  exitCode: null,
  joined,
  cwd: null,
  logging: false,
  searchSeq: 0,
});

export const hasTerminal = (kind: TabKind): boolean =>
  kind === "local" || kind === "ssh" || kind === "serial" || kind === "telnet";

function addTab(init: Pick<Tab, "kind" | "title"> & Partial<Tab>): Tab {
  const panes = hasTerminal(init.kind) ? [newPane()] : [];
  app.tabs.push({
    id: uid(),
    shell: null,
    req: null,
    connId: null,
    connecting: false,
    panes,
    layout: { cols: 1, rows: 1 },
    focusedPane: panes[0]?.id ?? "",
    sidePanel: true,
    follow: readStore(FOLLOW_KEY) !== "0",
    offerSave: false,
    reconnect: null,
    autoTitle: init.title,
    ...init,
  });
  const tab = app.tabs[app.tabs.length - 1]; // reactive proxy
  app.order.push(tab.id);
  app.activeId = tab.id;
  return tab;
}

export const activeTab = (): Tab | undefined => app.tabs.find((t) => t.id === app.activeId);

/** Without a shell, the default from settings; if that is missing too (or no longer exists), null: the backend's first shell */
const resolveShell = (shell: ShellInfo | null): ShellInfo | null =>
  shell ?? app.shells.find((x) => x.id === settings.defaultShell) ?? null;

/** The shell a local tab opened without one runs (null: the backend's first shell) */
export const defaultShellId = (): string | null => resolveShell(null)?.id ?? null;

export function openLocal(shell: ShellInfo | null): void {
  const s = resolveShell(shell);
  addTab({ kind: "local", title: s?.name ?? tr("session.localTitle"), shell: s?.id ?? null });
}

/** A shell by its stored id (or a path from older records); an unknown one is tried by its path */
const shellById = (id: string | null): ShellInfo | null =>
  id
    ? (app.shells.find((x) => x.id === id) ??
      app.shells.find((x) => x.path === id && !x.args.length) ?? { id, name: id.split(/[\\/]/).pop() || id, path: id, args: [] })
    : null;

const localOpenListeners = new Set<(shell: string | null, cwd: string) => void>();
/** Subscribe to local folder opens (used by recent projects without circular imports) */
export function onLocalOpen(fn: (shell: string | null, cwd: string) => void): () => void {
  localOpenListeners.add(fn);
  return () => localOpenListeners.delete(fn);
}

/** "New tab in this folder": a local tab with the given shell (a WSL distro too) opened in the folder */
export function openLocalIn(shell: string | null, cwd: string, projectSpace = true): void {
  openLocal(shellById(shell));
  const tab = activeTab();
  if (tab?.panes[0]) {
    tab.panes[0].localCwd = cwd;
    tab.projectSpace = projectSpace;
  }
  // The shell the tab actually runs (the default one resolved), so one folder is recorded once
  for (const fn of localOpenListeners) fn(tab?.shell ?? shell, cwd);
}

/** Serial port terminal (a device can open in one tab only; a second open errors in the backend) */
export function openSerial(port: string, baud: number, settings: SerialSettings = SERIAL_DEFAULTS): void {
  addTab({ kind: "serial", title: `${port.split(/[\\/]/).pop() || port} @ ${baud}`, serial: { port, baud, ...settings } });
}

export function openForwards(): void {
  const t = app.tabs.find((t) => t.kind === "forwards");
  if (t) app.activeId = t.id;
  else addTab({ kind: "forwards", title: tr("session.forwardsTitle") });
}

export function openVnc(req: VncConnectRequest, title?: string): Promise<void> {
  const label = title || (req.port === 5900 ? req.host : `${bracketHost(req.host)}:${req.port}`);
  return connectVncTab(addTab({ kind: "vnc", title: label, vncReq: req, offerSave: !req.profileId }));
}

export function openRdp(req: RdpConnectRequest, title?: string): Promise<void> {
  const hostPort = req.port === 3389 ? req.host : `${bracketHost(req.host)}:${req.port}`;
  const label = title || (req.username ? `${req.username}@${hostPort}` : hostPort);
  return connectRdpTab(addTab({ kind: "rdp", title: label, rdpReq: req, offerSave: !req.profileId }));
}

/** user@host as the connection uses it: the linked identity's or inherited group-default username */
export const profileTarget = (p: Profile): string => formatProfileTarget(resolveProfile(p));

/** Also for panes and automatic reconnects: the linked identity and group defaults apply to every SSH connect */
function profileReq(raw: Profile): ConnectRequest {
  const p = resolveProfile(raw);
  return {
    host: p.host,
    port: p.port,
    username: p.username,
    auth: p.auth,
    keyPath: p.keyPath,
    profileId: p.id,
    secret: null,
    saveSecret: false,
    jumpProfileId: p.jumpProfileId,
    ...(p.forwardAgent ? { forwardAgent: true } : {}),
    ...(p.forwardX11 ? { forwardX11: true } : {}),
    ...(p.forwardX11 && p.forwardX11Trusted ? { forwardX11Trusted: true } : {}),
    ...(p.forwardX11 && settings.x11Display ? { x11Display: settings.x11Display } : {}),
    ...(p.keepaliveSecs != null ? { keepaliveSecs: p.keepaliveSecs } : {}),
    ...(p.sftpLanes ? { sftpLanes: p.sftpLanes } : {}),
    ...(p.conservativeSftp ? { conservativeSftp: true } : {}),
    ...(p.compression ? { compression: true } : {}),
    ...(p.certPath ? { certPath: p.certPath } : {}),
    ...(p.proxy ? { proxy: p.proxy } : {}),
    ...(p.proxyCommand ? { proxyCommand: p.proxyCommand } : {}),
  };
}

/** The server and login of a request: a profile edited to another server must not use the old one's connection */
function connAddress(req: ReturnType<typeof tabReq>): string | undefined {
  if (!req) return undefined;
  if ("endpoint" in req) return JSON.stringify([req.endpoint, req.bucket || null, req.accessKey, req.credentialsProfile ?? null]);
  const { host, port } = req;
  return JSON.stringify([
    host.toLowerCase(),
    port,
    "username" in req ? req.username : null,
    ("jumpProfileId" in req && req.jumpProfileId) || null,
    "protocol" in req ? req.protocol : "tls" in req ? !!req.tls : null,
    ("basePath" in req && req.basePath) || null,
  ]);
}

/** The profile's open connection (if any); SFTP tabs and panes use it without re-authenticating */
function liveConn(profileId: string): string | null {
  const p = app.profiles.find((x) => x.id === profileId);
  const address = p && connAddress(profileRequest(p));
  return (
    Object.entries(app.connections).find(
      ([, c]) => c.profileId === profileId && c.status === "connected" && (!address || !c.address || c.address === address),
    )?.[0] ?? null
  );
}

const isFtpProtocol = (p: Protocol | undefined): p is FtpConnectRequest["protocol"] => p === "ftp" || p === "ftps" || p === "ftpes";
const isWebDavProtocol = (p: Protocol | undefined): p is "webdav" | "webdavs" => p === "webdav" || p === "webdavs";

function ftpProfileReq(p: Profile): FtpConnectRequest {
  return {
    host: p.host,
    port: p.port,
    protocol: isFtpProtocol(p.protocol) ? p.protocol : "ftp",
    username: p.username,
    profileId: p.id,
    secret: null,
    saveSecret: false,
    ...(p.ftpActive ? { ftpActive: true } : {}),
    ...(p.ftpLatin1 ? { ftpLatin1: true } : {}),
    ...(p.maxTransfers ? { maxTransfers: p.maxTransfers } : {}),
  };
}

function s3ProfileReq(p: Profile): S3ConnectRequest {
  return {
    endpoint: p.s3?.endpoint || p.host,
    region: p.s3?.region || "us-east-1",
    bucket: p.s3?.bucket ?? null,
    pathStyle: !!p.s3?.pathStyle,
    accessKey: p.username,
    credentialsProfile: p.s3?.credentialsProfile,
    profileId: p.id,
    secret: null,
    saveSecret: false,
  };
}

function webdavProfileReq(p: Profile): WebDavConnectRequest {
  return {
    host: p.host,
    port: p.port,
    tls: p.protocol === "webdavs",
    basePath: p.webdavPath ?? null,
    username: p.username,
    profileId: p.id,
    secret: null,
    saveSecret: false,
  };
}

function vncProfileReq(p: Profile): VncConnectRequest {
  return {
    ...(p.vncTls ? { tls: true } : {}),
    host: p.host,
    port: p.port,
    profileId: p.id,
    secret: null,
    saveSecret: false,
    jumpProfileId: p.jumpProfileId ?? null,
    viewOnly: p.rdpViewOnly ?? undefined,
  };
}

/** FreeRDP 3 options, the same for the embedded and the native engine (IronRDP ignores them) */
const rdpAdvanced = (p: Profile) => ({
  gateway: p.rdpGateway ?? undefined,
  printers: p.rdpPrinters ?? undefined,
  smartcards: p.rdpSmartcards ?? undefined,
  adminSession: p.rdpAdminSession ?? undefined,
  startProgram: p.rdpStartProgram ?? undefined,
  loadBalanceInfo: p.rdpLoadBalanceInfo ?? undefined,
});

function rdpProfileReq(p: Profile): RdpConnectRequest {
  return {
    host: p.host,
    port: p.port,
    username: p.username,
    domain: p.rdpDomain ?? null,
    width: p.rdpWidth ?? undefined,
    height: p.rdpHeight ?? undefined,
    scaleFactor: p.rdpScaleFactor ?? undefined,
    quality: p.rdpQuality ?? undefined,
    security: p.rdpSecurity ?? undefined,
    legacyTls: p.rdpLegacyTls ?? undefined,
    ...rdpAdvanced(p),
    clipboard: p.rdpClipboard ?? undefined,
    audio: p.rdpAudio ?? undefined,
    microphone: p.rdpMicrophone ?? undefined,
    sharedFolder: p.rdpSharedFolder ?? undefined,
    keyboardLayout: p.rdpKeyboardLayout ?? undefined,
    viewOnly: p.rdpViewOnly ?? undefined,
    profileId: p.id,
    secret: null,
    saveSecret: false,
    jumpProfileId: p.jumpProfileId ?? null,
  };
}

/** The request the profile connects with now; null for protocols without a connection of their own (Telnet, serial) */
function profileRequest(raw: Profile): ReturnType<typeof tabReq> {
  const p = resolveProfile(raw);
  const proto = p.protocol ?? "ssh";
  if (proto === "ssh") return profileReq(p);
  if (isFtpProtocol(proto)) return ftpProfileReq(p);
  if (proto === "s3") return s3ProfileReq(p);
  if (isWebDavProtocol(proto)) return webdavProfileReq(p);
  if (proto === "vnc") return vncProfileReq(p);
  if (proto === "rdp") return rdpProfileReq(p);
  return null;
}

/**
 * The request a (re)connect uses: built from the profile as it is now, so an edit (new port, host, login) takes effect.
 * Kept as it was without a profile (quick connection, vault locked, deleted) and after a change to another protocol.
 */
function currentReq<T extends NonNullable<ReturnType<typeof tabReq>>>(req: T, ok: (p: Protocol) => boolean): T {
  const p = req.profileId ? app.profiles.find((x) => x.id === req.profileId) : undefined;
  if (!p || !ok(p.protocol ?? "ssh")) return req;
  return { ...(profileRequest(p) as T), secret: req.secret, saveSecret: req.saveSecret };
}

/** Resolves when the connection attempt ends (to connect sequentially during session restore) */
export function openProfile(
  p: Profile,
  kind: "ssh" | "sftp" = "ssh",
  fmPaths?: { local?: string; remote?: string },
): Promise<void> {
  touchRecent(p.id);
  // A linked identity and the group defaults are applied now, so their latest values are used
  p = resolveProfile(p);
  const proto = p.protocol ?? "ssh";
  if (isFtpProtocol(proto)) {
    const ftpReq = ftpProfileReq(p);
    return connectFtpTab(addTab({ kind: "ftp", title: p.name, ftpReq, ...(fmPaths ? { fmPaths } : {}) }));
  }
  if (proto === "s3") {
    const s3Req = s3ProfileReq(p);
    return connectS3Tab(addTab({ kind: "s3", title: p.name, s3Req, ...(fmPaths ? { fmPaths } : {}) }));
  }
  if (proto === "webdav" || proto === "webdavs") {
    const webdavReq = webdavProfileReq(p);
    return connectWebDavTab(addTab({ kind: "webdav", title: p.name, webdavReq, ...(fmPaths ? { fmPaths } : {}) }));
  }
  if (proto === "vnc") {
    const vncReq = vncProfileReq(p);
    return connectVncTab(addTab({ kind: "vnc", title: p.name, vncReq }));
  }
  if (proto === "rdp") {
    const openEmbedded = () => connectRdpTab(addTab({ kind: "rdp", title: p.name, rdpReq: rdpProfileReq(p) }));
    if (p.rdpEngine === "freerdp" && !p.rdpViewOnly && !p.rdpKeyboardLayout) {
      return (async () => {
        const outcome = await launchNativeRdp({
          host: p.host,
          port: p.port,
          username: p.username,
          domain: p.rdpDomain ?? undefined,
          profileId: p.id,
          jumpProfileId: p.jumpProfileId ?? undefined,
          title: p.name,
          width: p.rdpWidth ?? undefined,
          height: p.rdpHeight ?? undefined,
          scaleFactor: p.rdpScaleFactor ?? undefined,
          quality: p.rdpQuality ?? undefined,
          clipboard: p.rdpClipboard ?? undefined,
          audio: p.rdpAudio ?? undefined,
          microphone: p.rdpMicrophone ?? undefined,
          multiMonitor: p.rdpMultiMonitor ?? undefined,
          autoReconnect: p.rdpAutoReconnect ?? undefined,
          sharedFolder: p.rdpSharedFolder ?? undefined,
          security: p.rdpSecurity ?? undefined,
          legacyTls: p.rdpLegacyTls ?? undefined,
          ...rdpAdvanced(p),
        });
        if (outcome === "launched" || outcome === "cancelled") return;
        await openEmbedded();
      })();
    }
    return openEmbedded();
  }
  if (proto === "telnet") {
    addTab({ kind: "telnet", title: p.name, telnet: { host: p.host, port: p.port, profileId: p.id } });
    return Promise.resolve();
  }
  if (proto === "serial") {
    const s = p.serial ?? { baud: 115200, ...SERIAL_DEFAULTS };
    addTab({
      kind: "serial",
      title: p.name,
      serial: {
        port: p.host,
        baud: s.baud,
        dataBits: s.dataBits,
        parity: s.parity,
        stopBits: s.stopBits,
        flowControl: s.flowControl,
        ...(s.view ? { view: s.view } : {}),
        profileId: p.id,
      },
    });
    return Promise.resolve();
  }
  const req = profileReq(p);
  const title = kind === "sftp" ? `SFTP: ${p.name}` : p.name;
  // SFTP uses the same profile's open connection (no re-authentication needed)
  const live = kind === "sftp" ? liveConn(p.id) : null;
  if (live) addTab({ kind, title, req, connId: live, ...(fmPaths ? { fmPaths } : {}) });
  else return connectTab(addTab({ kind, title, req, ...(fmPaths ? { fmPaths } : {}) }));
  return Promise.resolve();
}

/** The profile's open connection, else one from a new file manager tab (the usual sign-in prompts); null on error or cancel */
export async function profileConnection(profileId: string): Promise<string | null> {
  const live = liveConn(profileId);
  if (live) return live;
  const p = app.profiles.find((x) => x.id === profileId);
  if (!p) return null;
  await openProfile(p, "sftp");
  return liveConn(profileId);
}

/** Where a file manager connection points (user@host:port) for file versions; its label if neither a tab nor a profile has it */
export function connTarget(connId: string): string {
  const tab = app.tabs.find((t) => t.connId === connId);
  if (tab) return paneTarget(tab);
  const p = app.profiles.find((x) => x.id === app.connections[connId]?.profileId);
  if (p) return `${resolveProfile(p).username}@${p.host}:${p.port}`;
  return app.connections[connId]?.label || connId;
}

/** A hand-typed target's saved profile: matching protocol (match), same host in any case, same port if one was typed */
function findSaved(target: { host: string; port: number; portGiven: boolean }, match: (p: Profile) => boolean): Profile | undefined {
  const h = target.host.toLowerCase();
  return app.profiles.find((p) => match(p) && p.host.toLowerCase() === h && (!target.portGiven || p.port === target.port));
}

/**
 * Whether a saved S3 session is on this server (host and port, 443 if none is typed) and may show the bucket. An address
 * is always `host[:port][/bucket]`: a bucket name alone names a server that no session has.
 */
function onS3Server(p: Profile, endpoint: string, bucket: string | null): boolean {
  const server = (address: string) => {
    const { protocol, hostname, port } = new URL(/^https?:\/\//i.test(address) ? address : `https://${address}`);
    return `${hostname}:${port || (protocol === "http:" ? 80 : 443)}`;
  };
  try {
    return server(p.s3?.endpoint || p.host) === server(endpoint) && (!bucket || !p.s3?.bucket || p.s3.bucket === bucket);
  } catch {
    return false;
  }
}

/** Unsaved SSH/SFTP tab from a typed target (agent auth unless a key file was given) */
function openQuickSsh(host: string, port: number, username: string, keyPath: string | null, sftp: boolean, fmPaths?: { remote: string }): void {
  const req: ConnectRequest = {
    host,
    port,
    username,
    auth: keyPath ? "key" : "agent",
    keyPath,
    profileId: null,
    secret: null,
    saveSecret: false,
    jumpProfileId: null,
  };
  const title = sftp ? `SFTP: ${username}@${host}` : `${username}@${host}`;
  void connectTab(addTab({ kind: sftp ? "sftp" : "ssh", title, req, offerSave: true, ...(fmPaths ? { fmPaths } : {}) }));
}

/** Unsaved FTP/FTPS/FTPES tab from a typed target */
function openQuickFtp(protocol: FtpConnectRequest["protocol"], host: string, port: number, username: string, fmPaths?: { remote: string }): void {
  const ftpReq: FtpConnectRequest = { host, port, protocol, username, profileId: null, secret: null, saveSecret: false };
  void connectFtpTab(addTab({ kind: "ftp", title: `${username}@${host}`, ftpReq, offerSave: true, ...(fmPaths ? { fmPaths } : {}) }));
}

/**
 * Quick connect: if the input is a saved profile name, that profile opens. Supports URI schemes
 * (`ssh://`, `sftp://`, `ftp://`, `ftps://`, `ftpes://`, `telnet://`) as well as `[user@]host[:port]` and
 * `ssh [-p port] [-i key] [-l user] host`. Without a user name (for SSH/FTP), a matching saved profile opens
 * or a draft profile editor opens to enter the user name. false if malformed.
 */
export function quickConnect(text: string): boolean {
  const named = app.profiles.find((p) => p.name === text.trim());
  if (named) {
    void openProfile(named, "ssh");
    return true;
  }
  const parsed = parseQuickConnectUri(text);
  if (!parsed) return false;
  const { protocol, sftp, username, host, port, portGiven, keyPath, path } = parsed;

  if (protocol === "telnet") {
    const saved = findSaved(parsed, (p) => p.protocol === "telnet");
    if (saved) void openProfile(saved, "ssh");
    else addTab({ kind: "telnet", title: portGiven && port !== 23 ? `${bracketHost(host)}:${port}` : host, telnet: { host, port }, offerSave: true });
    return true;
  }

  if (protocol === "vnc") {
    const saved = findSaved(parsed, (p) => p.protocol === "vnc");
    if (saved) void openProfile(saved, "ssh");
    else {
      void openVnc(
        { host, port, profileId: null, secret: null, saveSecret: false, jumpProfileId: null },
        portGiven && port !== 5900 ? `${bracketHost(host)}:${port}` : host,
      );
    }
    return true;
  }

  // A typed user name opens the saved session with that login: its key, jump host and password apply
  const sameUser = (p: Profile) => !username || resolveProfile(p).username === username;
  if (protocol === "rdp") {
    const saved = findSaved(parsed, (p) => p.protocol === "rdp" && sameUser(p));
    if (saved) {
      void openProfile(saved, "ssh");
      return true;
    }
    if (!username) {
      openEditor({ profile: null, draft: { name: host, protocol: "rdp", host, port } });
      return true;
    }
    const hostPort = portGiven && port !== 3389 ? `${bracketHost(host)}:${port}` : host;
    void openRdp(
      { host, port, username, domain: null, profileId: null, secret: null, saveSecret: false, jumpProfileId: null },
      `${username}@${hostPort}`,
    );
    return true;
  }

  const remote = path ? { remote: path } : undefined;
  if (protocol === "s3") {
    const endpoint = `https://${bracketHost(host)}${portGiven && port !== 443 ? `:${port}` : ""}`;
    const bucket = path ? path.replace(/^\/+/, "").split("/")[0] || null : null;
    const saved = app.profiles.find((p) => p.protocol === "s3" && onS3Server(p, endpoint, bucket) && (!username || p.username === username));
    if (saved) {
      void openProfile(saved, "ssh", remote);
      return true;
    }
    if (!username) {
      openEditor({ profile: null, draft: { name: host, protocol: "s3", host, port, s3: { endpoint, region: "us-east-1", bucket, pathStyle: false } } });
      return true;
    }
    const s3Req: S3ConnectRequest = {
      endpoint,
      region: "us-east-1",
      bucket,
      pathStyle: false,
      accessKey: username,
      profileId: null,
      secret: null,
      saveSecret: false,
    };
    void connectS3Tab(addTab({ kind: "s3", title: bucket ? `${host}/${bucket}` : host, s3Req, offerSave: true, ...(remote ? { fmPaths: remote } : {}) }));
    return true;
  }

  if (protocol === "webdav" || protocol === "webdavs") {
    const saved = findSaved(parsed, (p) => p.protocol === protocol && sameUser(p));
    if (saved) {
      // Folders of a session start at its base path, an address names the whole path
      const base = `/${(saved.webdavPath ?? "").replace(/^\/+|\/+$/g, "")}`;
      const below = remote && base !== "/" && `${path}/`.startsWith(`${base}/`);
      void openProfile(saved, "ssh", below ? { remote: path!.slice(base.length) || "/" } : remote);
      return true;
    }
    if (!username) {
      openEditor({ profile: null, draft: { name: host, protocol, host, port, ...(path ? { webdavPath: path } : {}) } });
      return true;
    }
    const webdavReq: WebDavConnectRequest = {
      host,
      port,
      tls: protocol === "webdavs",
      basePath: path,
      username,
      profileId: null,
      secret: null,
      saveSecret: false,
    };
    void connectWebDavTab(addTab({ kind: "webdav", title: `${username}@${host}`, webdavReq, offerSave: true }));
    return true;
  }

  if (protocol === "ftp" || protocol === "ftps" || protocol === "ftpes") {
    const saved = findSaved(parsed, (p) => p.protocol === protocol && sameUser(p));
    if (saved) {
      void openProfile(saved, "ssh", remote);
      return true;
    }
    if (!username) {
      openEditor({ profile: null, draft: { name: host, protocol, host, port } });
      return true;
    }
    openQuickFtp(protocol, host, port, username, remote);
    return true;
  }

  // A key file given with -i is meant to be used instead of the saved login
  const saved = findSaved(parsed, (p) => (!p.protocol || p.protocol === "ssh") && sameUser(p) && !(username && keyPath));
  if (saved) {
    void openProfile(saved, sftp ? "sftp" : "ssh", sftp ? remote : undefined);
    return true;
  }
  if (!username) {
    openEditor({ profile: null, draft: { name: host, host, port, ...(keyPath ? { auth: "key", keyPath } : {}) } });
    return true;
  }
  openQuickSsh(host, port, username, keyPath, sftp, sftp ? remote : undefined);
  return true;
}

/** Executes a single CLI / URI launch request once the vault is unlocked */
export function applyLaunchRequest(req: LaunchRequest): void {
  if (req.kind === "local") {
    openLocal(null);
    return;
  }
  if (req.kind === "profile") {
    const q = req.name.trim();
    const found =
      app.profiles.find((p) => p.name === q) ??
      app.profiles.find((p) => p.name.trim().toLowerCase() === q.toLowerCase());
    if (found) void openProfile(found, req.sftp ? "sftp" : "ssh");
    else toast(`${tr("err.profile.notFound")}: ${q}`, "error");
    return;
  }
  if (req.kind === "telnet") {
    const saved = findSaved(req, (p) => p.protocol === "telnet");
    if (saved) void openProfile(saved, "ssh");
    else {
      const title = req.portGiven ? `${bracketHost(req.host)}:${req.port}` : req.host;
      addTab({ kind: "telnet", title, telnet: { host: req.host, port: req.port } });
    }
    return;
  }
  if (req.kind === "ftp") {
    const fmPaths = req.remotePath ? { remote: req.remotePath } : undefined;
    const saved = findSaved(req, (p) => p.protocol === req.protocol && (!req.username || resolveProfile(p).username === req.username));
    if (saved) {
      void openProfile(saved, "ssh", fmPaths);
      return;
    }
    if (!req.username) {
      openEditor({ profile: null, draft: { name: req.host, host: req.host, port: req.port, protocol: req.protocol } });
      return;
    }
    openQuickFtp(req.protocol, req.host, req.port, req.username, fmPaths);
    return;
  }
  // req.kind === "ssh" (SSH or SFTP)
  const fmPaths = req.sftp && req.remotePath ? { remote: req.remotePath } : undefined;
  const saved = findSaved(
    req,
    (p) => (!p.protocol || p.protocol === "ssh") && (!req.username || (resolveProfile(p).username === req.username && !req.keyPath)),
  );
  if (saved) {
    void openProfile(saved, req.sftp ? "sftp" : "ssh", fmPaths);
    return;
  }
  if (!req.username) {
    openEditor({
      profile: null,
      draft: { name: req.host, host: req.host, port: req.port, ...(req.keyPath ? { auth: "key", keyPath: req.keyPath } : {}) },
    });
    return;
  }
  openQuickSsh(req.host, req.port, req.username, req.keyPath, req.sftp, fmPaths);
}

/** Drains and executes pending CLI / URI launch requests from the backend */
export async function drainLaunchRequests(): Promise<void> {
  if (app.vault !== "unlocked" || tabWindow) return;
  const reqs = await api.launchTake().catch((e: unknown) => {
    console.error("Failed to take launch requests", e);
    return [];
  });
  if (!Array.isArray(reqs) || reqs.length === 0 || app.vault !== "unlocked") return;
  for (const r of reqs) applyLaunchRequest(r);
}

/** The profile fields of an unsaved tab's connection; null when it has none */
function tabDraft(tab: Tab): Partial<Profile> | null {
  if (tab.req) {
    const { host, port, username, auth, keyPath } = tab.req;
    return { host, port, username, auth, keyPath };
  }
  if (tab.ftpReq) {
    const { protocol, host, port, username } = tab.ftpReq;
    return { protocol, host, port, username };
  }
  if (tab.s3Req) {
    const { endpoint, region, bucket, pathStyle, accessKey } = tab.s3Req;
    return { protocol: "s3", host: endpoint, username: accessKey, s3: { endpoint, region, bucket: bucket ?? null, pathStyle: !!pathStyle } };
  }
  if (tab.webdavReq) {
    const { tls, host, port, username, basePath } = tab.webdavReq;
    return { protocol: tls ? "webdavs" : "webdav", host, port, username, ...(basePath ? { webdavPath: basePath } : {}) };
  }
  if (tab.vncReq) return { protocol: "vnc", host: tab.vncReq.host, port: tab.vncReq.port };
  if (tab.rdpReq) {
    const { host, port, username, domain } = tab.rdpReq;
    return { protocol: "rdp", host, port, username, ...(domain ? { rdpDomain: domain } : {}) };
  }
  return tab.telnet ? { protocol: "telnet", host: tab.telnet.host, port: tab.telnet.port } : null;
}

/** Reconnects use the saved profile from now on */
function linkTabToProfile(tab: Tab, p: Profile): void {
  if (tab.telnet) {
    if (p.protocol === "telnet") tab.telnet = { host: p.host, port: p.port, profileId: p.id };
    return;
  }
  const field: ReqField | null = tab.req ? "req" : tab.ftpReq ? "ftpReq" : tab.s3Req ? "s3Req" : tab.webdavReq ? "webdavReq" : tab.vncReq ? "vncReq" : tab.rdpReq ? "rdpReq" : null;
  if (field) Object.assign(tab, { [field]: currentReq({ ...tab[field]!, profileId: p.id }, (proto) => sameKind(field, proto)) });
}

const sameKind = (field: ReqField, p: Protocol): boolean =>
  field === "ftpReq" ? isFtpProtocol(p) : field === "webdavReq" ? isWebDavProtocol(p) : p === (field === "req" ? "ssh" : field.slice(0, -3));

/** Dialog to save a quick connection tab; once saved, the tab and connection are linked to the new profile */
export function saveTabAsProfile(tab: Tab): void {
  const draft = tabDraft(tab);
  if (!draft) return;
  app.editor = {
    profile: null,
    tabId: tab.id,
    draft: { name: tab.title, ...draft },
    onSaved: (p) => {
      tab.offerSave = false;
      linkTabToProfile(tab, p);
      tab.autoTitle = p.name;
      if (!tab.renamed) tab.title = p.name;
      const c = tab.connId ? app.connections[tab.connId] : undefined;
      if (c) Object.assign(c, { profileId: p.id, label: p.name });
      touchRecent(p.id);
    },
  };
}

const livePane = (p: Pane): boolean => !!p.termId && !p.exited;

/** Connection ids of text editors with unsaved changes (one entry per open editor; the editor adds and removes it) */
export const unsavedEditors = $state<string[]>([]);

/** Unsaved text of an editor whose connection dropped; reopened by the next visible editor of the same server (scope) */
export interface StrandedEditor {
  scope: string;
  /** Dropped connection; follows reconnects, the text is discarded when the connection is closed for good */
  connId: string;
  path: string;
  text: string;
  original: string;
}
export const strandedEditors: StrandedEditor[] = [];

export const tabConns = (t: Tab): (string | null)[] => [t.connId, ...t.panes.map(paneConn)];

/** Connections that close with these tabs and panes (nothing else uses them; see releaseConn) */
function connsClosedWith(tabs: Tab[], panes: Pane[] = []): Set<string> {
  const kept = app.tabs
    .filter((t) => !tabs.includes(t))
    .flatMap((t) => [t.connId, ...t.panes.filter((p) => !panes.includes(p)).map(paneConn)]);
  const gone = [...tabs.flatMap(tabConns), ...panes.map(paneConn)];
  return new Set(gone.filter((c): c is string => !!c && !kept.includes(c)));
}

/** Transfers, external edits and unsaved/kept editor text lost when these connections close (null: all, on quit) */
function pendingWork(conns: Set<string> | null): number {
  const lost = (c: string | null | undefined): boolean => !conns || (!!c && conns.has(c));
  const active = transfers.filter(
    (t) =>
      (t.status === "running" || t.status === "queued" || t.status === "paused" || (t.status === "error" && t.retryAt !== null)) &&
      (lost(t.connId) || lost(t.dstConnId)),
  );
  return (
    active.length +
    externalEdits.filter((e) => lost(e.connId)).length +
    unsavedEditors.filter(lost).length +
    strandedEditors.filter((s) => lost(s.connId)).length
  );
}

const hasAgent = (pane: Pane): boolean => livePane(pane) && !!pane.agent && !pane.agent.ended;
const hasAgentTabs = (tabs: Tab[]): boolean => tabs.some((tab) => tab.panes.some(hasAgent));

const hasLiveTabs = (tabs: Tab[]): boolean =>
  tabs.some((t) => t.panes.some(livePane) || ((t.kind === "ssh" || t.kind === "vnc" || t.kind === "rdp") && tabStatus(t) === "connected"));

/** Running agents and work that would be lost need confirmation regardless of the general close setting */
export function confirmCloseTabs(tabs: Tab[]): Promise<boolean> {
  return confirmLive(hasLiveTabs(tabs), pendingWork(connsClosedWith(tabs)), hasAgentTabs(tabs));
}

let askingClose = false;

/**
 * The window can show an in-app question, which starts on Cancel. The native one, whose default button may be Yes, is
 * for a locked vault and a window that is hidden or minimized.
 */
const canAskHere = (): boolean => !vaultClosed() && !document.hidden;

/** beforeAsk runs only when the dialog is shown (quitting, which has its own guard) */
async function confirmLive(hasLive: boolean, work = 0, agent = false, beforeAsk?: () => Promise<void>): Promise<boolean> {
  if (!work && !agent && (!settings.confirmCloseTab || !hasLive)) return true;
  // A second click while the question is on its way: one dialog
  if (askingClose && !beforeAsk) return false;
  askingClose = true;
  // A failure here must not skip the question (quitting would lose the work): the dialog is still asked
  await beforeAsk?.().catch((e: unknown) => console.error("Failed to show the window", e));
  const title = tr("tabs.confirmCloseTitle");
  const body = work ? tr("tabs.confirmCloseWorkBody", { count: work }) : tr("tabs.confirmCloseBody");
  try {
    if (!beforeAsk && canAskHere()) return !!(await ask<boolean>({ type: "confirm", title, body, action: tr("tabMenu.close") }));
    return await askDialog(body, { title, kind: "warning" });
  } catch (e) {
    console.error("Failed to ask before closing", e);
    return !work && !agent;
  } finally {
    askingClose = false;
  }
}

let quitting = false;

/**
 * Main window: open tab windows → what quitting would end there, their waiting agents and open projects (they report it
 * on every change)
 */
export const otherWindows = new SvelteMap<
  string,
  {
    live: boolean;
    agent?: boolean;
    work: number;
    waiting: number;
    working?: number;
    error?: number;
    done?: number;
    projects?: { key: string; name: string; path?: string; branch?: string | null }[];
    /** Its tabs for the saved session: they reopen in the main window */
    tabs?: SavedTab[];
  }
>();

/** Agents waiting in the open tab windows (counted in the main window's Projects badge) */
export const otherWaiting = (): number => [...otherWindows.values()].reduce((n, w) => n + w.waiting, 0);

/** Cross-window agent totals across all open tab windows */
export const otherAgentCounts = (): { blocked: number; working: number; error: number; done: number } => {
  let blocked = 0;
  let working = 0;
  let error = 0;
  let done = 0;
  for (const w of otherWindows.values()) {
    blocked += w.waiting;
    working += w.working ?? 0;
    error += w.error ?? 0;
    done += w.done ?? 0;
  }
  return { blocked, working, error, done };
};

/** Registered by tabWindows.svelte.ts so focusing another window also jumps to its waiting agent pane */
let notifyOtherWindowFocus: ((label: string) => void) | null = null;
export const setOtherWindowFocusHook = (fn: ((label: string) => void) | null): void => {
  notifyOtherWindowFocus = fn;
};
let lastFocusedOtherWindow: string | null = null;

/**
 * Unminimizes and focuses the next other window that has an agent in the given state (waiting by default).
 * Cycles through windows when more than one has such agents. Returns false if none.
 */
export function focusOtherWaitingWindow(state: "blocked" | "working" | "error" | "done" = "blocked"): boolean {
  const labels = [...otherWindows.entries()].filter(([, w]) => (state === "blocked" ? w.waiting : (w[state] ?? 0)) > 0).map(([l]) => l);
  if (!labels.length) return false;
  const prev = lastFocusedOtherWindow ? labels.indexOf(lastFocusedOtherWindow) : -1;
  const target = labels[(prev + 1) % labels.length];
  lastFocusedOtherWindow = target;
  api.tabWindowFocus(target).then(
    // The window jumps to its next waiting agent on this signal; for other states it only comes to the front
    () => state === "blocked" && notifyOtherWindowFocus?.(target),
    () => (state === "blocked" ? toast(tr("session.agentWaitingElsewhere")) : console.warn("Tab window could not be focused", target)),
  );
  return true;
}

/** What closing this window would end: live sessions and pending work (transfers, edits) */
export const closeCost = () => ({
  live: hasLiveTabs(app.tabs),
  agent: hasAgentTabs(app.tabs),
  work: pendingWork(null),
});

let askingQuit = false;

/**
 * The question before anything that ends the app (window close, tray Quit, update restart and install): asked like closing
 * every tab. Everything is counted, also work of connections no tab uses anymore (offline external edit drafts, kept
 * editor text) and the other windows. False also while it is already being asked.
 */
export async function confirmQuit(): Promise<boolean> {
  if (askingQuit) return false;
  askingQuit = true;
  try {
    // The window may be hidden in the tray: shown only when there is something to ask
    const others = [...otherWindows.values()];
    const live = hasLiveTabs(app.tabs) || others.some((w) => w.live);
    const work = pendingWork(null) + others.reduce((n, w) => n + w.work, 0);
    const agent = hasAgentTabs(app.tabs) || others.some((w) => w.agent || w.waiting || w.working);
    return await confirmLive(live, work, agent, api.appShow);
  } finally {
    askingQuit = false;
  }
}

/** Window close / tray Quit */
export async function requestQuit(): Promise<void> {
  // Close button and tray Quit can fire again while the dialog is open
  if (quitting) return;
  quitting = true;
  try {
    if (!(await confirmQuit())) return;
    await settleBeforeQuit();
    session.closing = true; // the tab windows go first: their tabs stay in the record
    await api.appQuit();
  } catch (e) {
    session.closing = false;
    toast(errorText(e), "error");
  } finally {
    quitting = false;
  }
}

/** What quitting writes first; also before an update restarts the app, which bypasses requestQuit */
export async function settleBeforeQuit(): Promise<void> {
  await Promise.all([...beforeQuit].map((f) => f()));
  await refreshFinalLocalCwds();
  await flushSettingsSave();
  await persistNow();
}

/** The project folder of a local tab's focused pane, with its WSL distro; null when it is not known */
function tabProject(tab: Tab): string | null {
  const pane = focusedPane(tab) ?? tab.panes[0];
  if (!pane?.localCwd || pane.remoteHost || !isLocalPane(tab, pane)) return null;
  const shell = effectivePaneShell(tab, pane);
  const distro = shell?.startsWith("wsl:") ? shell.slice(4) : null;
  return `${distro ?? ""}\n${projectDir(pane.localCwd, distro)}`;
}

/** The tab shown once `tab` (was at `at` in the order) is gone: a project terminal stays in its project, then in Projects */
function nextActive(tab: Tab, at: number): string | null {
  const nearest = (ids: string[]): string | undefined => ids.find((id) => app.order.indexOf(id) >= at) ?? ids.at(-1);
  if (inProjects(tab)) {
    const open = app.tabs.filter(inProjects);
    const own = tabProject(tab);
    const idsOf = (tabs: Tab[]): string[] => app.order.filter((id) => tabs.some((x) => x.id === id));
    const next = (own && nearest(idsOf(open.filter((x) => tabProject(x) === own)))) || nearest(idsOf(open));
    if (next) return next;
  }
  return nearest(app.order) ?? null;
}

/** Takes the tab out of the window; its sessions and connections are left to the caller */
function removeTab(id: string): Tab | undefined {
  const i = app.tabs.findIndex((t) => t.id === id);
  if (i < 0) return undefined;
  app.focusSeq++;
  const [tab] = app.tabs.splice(i, 1);
  const o = app.order.indexOf(id);
  if (o >= 0) app.order.splice(o, 1);
  if (app.activeId === id) app.activeId = nextActive(tab, Math.max(0, o));
  const retrying = !!tab.reconnect;
  if (retrying) cancelReconnect(tab);
  dismissPrompts(tab.id);
  for (const p of tab.panes) stopWaiting(p.id);
  forgetTab(id);
  if (app.editor?.tabId === id) app.editor = null;
  if (lockedEditor?.tabId === id) lockedEditor = null;
  // It was bringing the connection back for the tabs and panes sharing it too: one of those goes on
  const c = tab.connId ? app.connections[tab.connId] : undefined;
  if (retrying && c) reconnectShared(tab.connId!, c, lossMessage(c.label, tab.lastError));
  return tab;
}

/** remember: false for a tab that never connected (nothing to reopen or undo) */
export function closeTab(id: string, remember = true): void {
  // Handed over to another window: it leaves through releaseMovedTab, its sessions live on there
  if (leavingTabs.has(id)) return;
  const tab = removeTab(id);
  if (!tab) return;
  for (const p of tab.panes) cancelPaneCommand(p.id);
  tabErrorToasts.delete(id);
  reopened.delete(id);
  if (remember) rememberClosed(tab);
  if (remember && (tabReq(tab) || tab.telnet || tab.serial))
    record("tab.close", tab.title, { target: paneTarget(tab), restore: { kind: "tab", snapshot: closedSnapshot(tab) } });
  if (ownsConn(tab.kind)) {
    const desktop = tab.kind === "vnc" || tab.kind === "rdp";
    if (desktop) vncFrameSinks.delete(tab.id);
    if (tab.connId) {
      const connId = tab.connId;
      if (tab.kind === "rdp") rdpCapsCache.delete(connId);
      if (app.connections[connId]?.status === "connected") record("conn.close", tab.title, { target: paneTarget(tab) });
      delete app.connections[connId];
      const disconnect = OWN_CONN_DISCONNECT[tab.kind];
      // A paused upload's part sits under its real name on the server: delete it before the connection goes
      if (desktop) trackConnClose(disconnect(connId).catch(() => {}));
      else trackConnClose(dropConn(connId).then(() => disconnect(connId).catch(() => {})));
    }
    return;
  }
  for (const c of new Set([tab.connId, ...tab.panes.map(paneConn)])) if (c) trackConnClose(releaseConn(c));
}

/** Tabs opened or pinned while the confirmation is pending stay open */
export async function requestCloseUnpinned(tabs: Tab[]): Promise<void> {
  const targets = tabs.filter((tab) => !tab.pinned && !inProjects(tab));
  if (!(await confirmCloseTabs(targets))) return;
  const approved = new Set(targets);
  for (const id of [...app.order]) {
    const tab = app.tabs.find((t) => t.id === id);
    if (tab && approved.has(tab) && !tab.pinned && !inProjects(tab)) closeTab(id);
  }
}

/** Bulk close leaves pinned tabs open */
const unpinnedIds = (ids: string[]): string[] => ids.filter((id) => !app.tabs.find((t) => t.id === id)?.pinned);

/** Closes every tab; `keepPinned` (the "Close all" menu item) leaves pinned tabs, closing the window does not */
export function closeAllTabs(keepPinned = false): void {
  for (const id of keepPinned ? unpinnedIds(app.order) : [...app.order]) closeTab(id);
}

// ---- Moving tabs between windows ----

/**
 * A tab as it travels to another window (event payload), without secrets. Its terminal text follows once the receiver
 * has taken the output over (tabScrollback), so nothing printed during the move is lost.
 */
export interface MovedTab {
  tab: Tab;
  /** The tab's connections; nothing else in the old window used them */
  connections: Record<string, Connection>;
  /** Local machine hostname so the receiver does not misclassify OSC 7 before loadLocalHost() resolves */
  localHost?: string;
  /** Clipboard images to delete from the servers when the connections close, by connection */
  pastedImages?: Record<string, string[]>;
}

/** Pane id → terminal text so far (plain text: colors are not kept) */
export type Scrollback = Record<string, string>;

/**
 * Why the tab cannot move with its live sessions (an i18n key), or null. A connection shared with another tab, a connection
 * being set up or reconnected, a shell still starting, or transfers and edits on it would split one connection's state over two windows.
 */
export function moveBlocker(tab: Tab): string | null {
  if (!hasTerminal(tab.kind) && tab.kind !== "rdp" && tab.kind !== "vnc") return "tabs.moveUnsupported";
  const conns = new Set(tabConns(tab).filter((c): c is string => !!c));
  const alone = connsClosedWith([tab]);
  if ([...conns].some((c) => !alone.has(c))) return "tabs.moveShared";
  if (tab.connecting || tab.reconnect || tab.panes.some((p) => p.connecting) || [...conns].some((c) => paneReconnecting.has(c)))
    return "tabs.moveBusy";
  // A shell still starting: its open result would arrive in this window and close the session the receiver shows. An
  // SSH tab without its connection (the first one failed) starts none.
  const startsShells = hasTerminal(tab.kind) && (tab.kind !== "ssh" || !!tab.connId);
  if (startsShells && tab.panes.some((p) => !p.termId && !p.exited)) return "tabs.moveBusy";
  return pendingWork(conns) ? "tabs.moveBusy" : null;
}

export function packTab(tab: Tab): MovedTab {
  const connections: Record<string, Connection> = {};
  const images: Record<string, string[]> = {};
  for (const c of tabConns(tab)) {
    if (!c || !app.connections[c]) continue;
    connections[c] = $state.snapshot(app.connections[c]);
    if (pastedImages.has(c)) images[c] = pastedImages.get(c)!;
  }
  const snap = $state.snapshot(tab);
  return {
    tab: {
      ...snap,
      req: noSecrets(snap.req),
      ftpReq: noSecrets(snap.ftpReq),
      s3Req: noSecrets(snap.s3Req),
      webdavReq: noSecrets(snap.webdavReq),
      vncReq: noSecrets(snap.vncReq),
      rdpReq: noSecrets(snap.rdpReq),
    },
    connections,
    pastedImages: images,
  };
}

/** Text of the tab's terminals, once the output their xterms still have queued is in (a pane gone meanwhile is skipped) */
export async function tabScrollback(tab: Tab): Promise<Scrollback> {
  const out: Scrollback = {};
  await Promise.all(
    tab.panes.map(async (p) => {
      const text = await paneActions.get(p.id)?.text();
      if (text) out[p.id] = text;
    }),
  );
  return out;
}

/** Terminals now shown by another window: TerminalPane must not close them when its tab goes away */
export const movedTerms = new Set<string>();

/** Tabs handed over to another window and about to leave: closing them here must not end their sessions */
export const leavingTabs = new Set<string>();

/** The tab lives in another window now: it leaves this one without closing its terminals or connections */
export function releaseMovedTab(id: string): void {
  leavingTabs.delete(id);
  const tab = app.tabs.find((t) => t.id === id);
  if (!tab) return;
  if (tab.kind === "vnc" || tab.kind === "rdp") vncFrameSinks.delete(tab.id);
  if (tab.kind === "rdp" && tab.connId) rdpCapsCache.delete(tab.connId);
  for (const p of tab.panes) {
    cancelPaneCommand(p.id);
    if (p.termId) movedTerms.add(p.termId);
  }
  for (const c of tabConns(tab)) {
    if (!c) continue;
    delete app.connections[c];
    startupDone.delete(c);
    pastedImages.delete(c);
  }
  removeTab(id);
}

/**
 * Output of a moved terminal: buffered from the attach until both the sender's text (snapshot) and the pane are there,
 * then the text is written first and the buffered output after it.
 */
export class AdoptedOutput {
  private buf: Uint8Array[] = [];
  private sink: TermOutput | null = null;
  private writeText: ((text: string) => void) | null = null;
  /** null until the sender's text arrives */
  private text: string | null = null;
  private live = false;
  /** Ack generation of this window's attachment (term_attach) */
  gen = 0;
  push = (b: Uint8Array): void => {
    if (this.live) this.sink!(b);
    else this.buf.push(b);
  };
  /** The sender's terminal text ("" if it never came) */
  snapshot(text: string): void {
    if (this.text !== null) return;
    this.text = text;
    this.flush();
  }
  attach(writeText: (text: string) => void, sink: TermOutput): void {
    this.writeText = writeText;
    this.sink = sink;
    this.flush();
  }
  private flush(): void {
    if (this.live || !this.sink || !this.writeText || this.text === null) return;
    this.live = true;
    if (this.text) this.writeText(this.text);
    for (const b of this.buf.splice(0)) this.sink(b);
  }
}
/** Pane id → output of a terminal moved into this window */
const adopted = new Map<string, AdoptedOutput>();
export function takeAdopted(paneId: string): AdoptedOutput | undefined {
  const a = adopted.get(paneId);
  adopted.delete(paneId);
  return a;
}

/**
 * Adds a tab moved from another window; resolves once its terminals send their output here (buffered until the
 * sender's text arrives). The returned function finishes the move with that text, or with null when the sender
 * kept the tab after all: then it leaves this window again without ending its sessions.
 */
export async function adoptTab({ tab: src, connections, pastedImages: images }: MovedTab): Promise<(scrollback: Scrollback | null) => void> {
  // Ids are per window: the tab and its panes get new ones
  const ids = new Map(src.panes.map((p) => [p.id, uid()]));
  const fresh = (old: string | null | undefined) => (old ? (ids.get(old) ?? null) : null);
  const outputs = new Map(src.panes.map((p) => [p.id, new AdoptedOutput()]));
  for (const [old, out] of outputs) adopted.set(ids.get(old)!, out);
  Object.assign(app.connections, connections);
  for (const [c, paths] of Object.entries(images ?? {})) pastedImages.set(c, paths);
  // Only a tab whose shells have started moves: the next pane must not run the startup command again
  if (src.kind === "ssh" && src.connId) startupDone.add(src.connId);
  app.tabs.push({
    ...src,
    id: uid(),
    // Like a new pane: with Multi command on here it does not join by itself, and a production pane joined there not at all
    panes: src.panes.map((p) => ({ ...p, id: ids.get(p.id)!, joined: !app.multiExec, joinedAs: undefined })),
    focusedPane: fresh(src.focusedPane) ?? "",
    zoomed: fresh(src.zoomed),
    reconnect: null,
    bell: false,
  });
  const tab = app.tabs[app.tabs.length - 1];
  // The sender drops its records: a reported state starts over here as the root record, so input and prompts still end it
  for (const p of tab.panes) {
    const a = p.agent;
    if (a?.source !== "osc7501") continue;
    const root: StatusReport & { ended?: true } = { id: "", state: a.state, app: a.app };
    if (a.kind) root.kind = a.kind;
    if (a.ended) root.ended = true;
    if (a.msg) root.msg = a.msg;
    agentRecords.set(p.id, new Map([["", root]]));
  }
  if (tab.pinned) app.order.splice(pinnedCount - 1, 0, tab.id);
  else app.order.push(tab.id);
  app.activeId = tab.id;
  for (const connId of Object.keys(connections)) void adoptForwards(connId);
  await Promise.all(
    tab.panes.map(async (pane) => {
      const out = adopted.get(pane.id);
      if (!pane.termId || !out) return;
      try {
        out.gen = await api.termAttach(pane.termId, out.push);
      } catch {
        // Ended while moving
        markExited(pane, null);
      }
    }),
  );
  if ((tab.kind === "rdp" || tab.kind === "vnc") && tab.connId) {
    const connId = tab.connId;
    if (!app.connections[connId]) {
      app.connections[connId] = {
        label: tab.title,
        profileId: tabReq(tab)?.profileId ?? null,
        status: "connected",
        address: connAddress(tabReq(tab)),
      };
    }
    await reattachDesktopTab(tab);
  }
  return (scrollback) => {
    if (scrollback) for (const [old, out] of outputs) out.snapshot(scrollback[old] ?? "");
    else {
      for (const p of tab.panes) adopted.delete(p.id);
      releaseMovedTab(tab.id);
    }
  };
}

// ---- Moving panes between tabs of this window (Projects view) ----

/**
 * Where a dropped pane goes: right after `after`, the grid growing beside it (row) or below it (col).
 * shortcut: a grid is one ordered list, so in a full 2x2+ grid "below" is the next cell; add cell targets if that confuses.
 */
export interface PaneDrop {
  after: Pane;
  dir: "row" | "col";
}

/** A pane that can move to another tab with its shell running: a running local shell */
export const movablePane = (tab: Tab, pane: Pane): boolean => isLocalPane(tab, pane) && !!pane.termId && !pane.exited;

/** Puts the pane right after `after` in the tab's order */
function placeAfter(tab: Tab, pane: Pane, after: Pane): void {
  const i = tab.panes.indexOf(pane);
  if (i < 0 || !tab.panes.includes(after) || pane === after) return;
  tab.panes.splice(i, 1);
  tab.panes.splice(tab.panes.indexOf(after) + 1, 0, pane);
}

/** Panes whose output is being taken over: a second move of the same pane waits for the first */
const movingPanes = new Set<string>();

/**
 * Moves a live pane to another tab of this window (to: null, a new tab) without ending its shell: the destination takes
 * the terminal over like a tab moved from another window (its text first, then what was printed meanwhile). The grid
 * grows like a split; the source tab closes with its last pane. Returns the destination tab, undefined if nothing moved.
 */
export async function movePaneToTab(pane: Pane, from: Tab, to: Tab | null, at?: PaneDrop): Promise<Tab | undefined> {
  if (to === from) {
    if (at) placeAfter(from, pane, at.after);
    revealPane(from, pane);
    return from;
  }
  if (!movablePane(from, pane) || (to && to.kind !== "local") || movingPanes.has(pane.id)) return;
  const full = (): boolean => !!to && to.panes.length >= MAX_PANES;
  if (full()) return void toast(tr("session.maxPanes", { max: MAX_PANES }));
  const termId = pane.termId!;
  const out = new AdoptedOutput();
  movingPanes.add(pane.id);
  let attached = false;
  let text: string;
  try {
    out.gen = await api.termAttach(termId, out.push);
    attached = true;
    text = (await paneActions.get(pane.id)?.text()) ?? "";
  } catch {
    if (attached) await paneActions.get(pane.id)?.reattach().catch(() => {});
    // Ended meanwhile: its exit shows where it is
    return;
  } finally {
    movingPanes.delete(pane.id);
  }
  // The pane or the destination went away (or filled up) meanwhile: the pane stays and gets its output back
  if (!app.tabs.includes(from) || !from.panes.includes(pane) || pane.termId !== termId || (to && !app.tabs.includes(to)) || full()) {
    await paneActions.get(pane.id)?.reattach().catch(() => {});
    return;
  }
  // A new id, like a tab from another window: the old TerminalPane forgets its own when it goes
  const moved: Pane = { ...$state.snapshot(pane), id: uid() };
  // On the tab's shell: a tab with another shell gets it as the pane's own source
  if (!moved.source && to && to.shell !== from.shell) moved.source = localSource(shellById(from.shell));
  adopted.set(moved.id, out);
  out.snapshot(text);
  movedTerms.add(termId);
  const records = agentRecords.get(pane.id);
  if (records) agentRecords.set(moved.id, records);
  // Migrate queued command / shell readiness and notify subscribers (e.g. agentReview, agentNotices)
  if (paneShellReady.delete(pane.id)) paneShellReady.add(moved.id);
  const pending = pendingCommands.get(pane.id);
  if (pending) {
    const hadTimer = pending.timer !== null;
    if (pending.timer !== null) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    pendingCommands.delete(pane.id);
    pendingCommands.set(moved.id, pending);
    if (hadTimer) schedulePaneCommand(moved.id, COMMAND_READY_FALLBACK_MS);
  }
  migrateAgentNotices(pane.id, moved.id);
  for (const fn of paneMovedHooks) fn(pane.id, moved.id);
  let dest = to;
  if (!dest) {
    openLocal(shellById(paneShell(from, pane)));
    dest = activeTab()!;
    dest.panes = [moved];
    dest.projectSpace = false;
  } else {
    const k = at ? dest.panes.indexOf(at.after) : -1;
    const i = k >= 0 ? k + 1 : Math.min(dest.panes.length, capacity(dest.layout));
    grow(dest, at?.dir);
    dest.panes.splice(i, 0, moved);
  }
  if (from.panes.length <= 1) closeTab(from.id, false);
  else closePane(from, pane.id);
  dest.zoomed = null;
  revealPane(dest, dest.panes.find((p) => p.id === moved.id)!);
  return dest;
}

/** Detaching a single pane keeps its terminal session; nothing reconnects */
export async function detachProjectPane(tab: Tab, pane: Pane): Promise<void> {
  if (!inProjects(tab) || !tab.panes.includes(pane)) return;
  if (tab.panes.length === 1) {
    tab.projectSpace = false;
    revealPane(tab, pane);
  } else {
    await movePaneToTab(pane, tab, null);
  }
}

/** Opens on its own in the project space; dropped on a pane, it splits that layout */
export function openTerminalIn(
  tab: Tab | undefined,
  shell: string | null,
  cwd: string,
  { at, command }: { at?: PaneDrop; command?: string } = {},
): void {
  let pane: Pane | undefined;
  if (tab && (at || (tab.projectSpace === undefined && !tab.pinned)) && tab.panes.length < MAX_PANES) {
    const same = tab.kind === "local" && tab.shell === shell;
    pane = splitPane(tab, at?.dir, { localCwd: cwd, ...(same ? {} : { source: localSource(shellById(shell)) }) });
  }
  if (tab && pane) {
    if (!at) tab.projectSpace = true;
    if (at) placeAfter(tab, pane, at.after);
    jumpToPane(tab, pane);
  } else {
    openLocalIn(shell, cwd);
    pane = activeTab()?.panes[0];
  }
  if (pane && command) queuePaneCommand(pane, command);
}

/**
 * Opens a new local tab with a saved grid layout and optional per-pane startup commands (Project Recipes).
 * Commands are only queued when passed; callers must obtain explicit user confirmation before passing commands.
 */
export function openProjectLayout(
  shell: string | null,
  cwd: string,
  layout: Layout,
  panes: { cwd?: string; command?: string; label?: string; shell?: string | null }[],
): Tab | undefined {
  const safeLayout = validLayout(layout) ?? { cols: 1, rows: 1 };
  openLocalIn(shell, cwd);
  const tab = activeTab();
  if (!tab) return undefined;
  const count = Math.max(1, Math.min(MAX_PANES, panes.length || capacity(safeLayout)));
  tab.layout = { ...safeLayout };
  tab.sizes = null;
  tab.zoomed = null;
  const first = tab.panes[0];
  if (first) {
    if (panes[0]?.cwd) first.localCwd = panes[0].cwd;
    if (panes[0]?.label) first.name = panes[0].label;
    if (panes[0]?.shell && panes[0].shell !== tab.shell) first.source = localSource(shellById(panes[0].shell));
    if (panes[0]?.command) queuePaneCommand(first, panes[0].command);
  }
  for (let i = 1; i < count; i++) {
    const spec = panes[i];
    const p = addPane(tab, i, {
      localCwd: spec?.cwd || cwd,
      ...(spec?.label ? { name: spec.label } : {}),
      ...(spec?.shell && spec.shell !== tab.shell ? { source: localSource(shellById(spec.shell)) } : {}),
    });
    if (spec?.command) queuePaneCommand(p, spec.command);
  }
  if (first) tab.focusedPane = first.id;
  syncTitle(tab);
  return tab;
}

/** An empty name gives the tab its automatic name back (the program's title or the name it was opened with) */
export function renameTab(id: string, title: string): void {
  const clean = title.trim().slice(0, 200);
  const t = app.tabs.find((x) => x.id === id);
  if (!t) return;
  if (clean) {
    t.autoTitle ??= t.title;
    Object.assign(t, { title: clean, renamed: true });
  } else {
    t.renamed = false;
    syncTitle(t);
  }
}

/** A program's title (OSC 0/2) when the user lets programs name tabs (settings.programTabTitle) */
function programTitle(pane: Pane | undefined): string | null | undefined {
  return settings.programTabTitle ? pane?.termTitle : null;
}

/** A tab not renamed by the user shows its profile/shell name, or its focused pane's program title if allowed */
export function syncTitle(tab: Tab): void {
  if (!tab.renamed) tab.title = programTitle(focusedPane(tab)) || tab.autoTitle || tab.title;
}

export function setPaneTitle(tab: Tab, pane: Pane, title: string): void {
  pane.termTitle = title.trim().slice(0, 200) || null;
  if (tab.focusedPane === pane.id) syncTitle(tab);
}

/** OSC 9;4 progress of the pane's program (null clears it) */
export function setPaneProgress(pane: Pane, progress: Pane["progress"]): void {
  pane.progress = progress;
}

/** An empty name goes back to the automatic pane label */
export function renamePane(pane: Pane, name: string): void {
  pane.name = name.trim().slice(0, 200) || null;
}

/** Pane name for its header and the hidden panes list */
export function paneLabel(tab: Tab, pane: Pane): string {
  if (pane.name) return pane.name;
  const base = programTitle(pane) || pane.source?.title || tab.autoTitle || tab.title;
  return `${base} #${tab.panes.indexOf(pane) + 1}`;
}

/** Where the pane's session runs (user@host:port, serial port, shell) */
export function paneTarget(tab: Tab, pane?: Pane): string {
  if (pane?.source) return pane.source.title;
  if (tab.req) return `${tab.req.username}@${tab.req.host}:${tab.req.port}`;
  if (tab.ftpReq) return `${tab.ftpReq.username}@${tab.ftpReq.host}:${tab.ftpReq.port}`;
  if (tab.s3Req) return tab.s3Req.bucket ? `${tab.s3Req.endpoint}/${tab.s3Req.bucket}` : tab.s3Req.endpoint;
  if (tab.webdavReq) return `${tab.webdavReq.username}@${tab.webdavReq.host}:${tab.webdavReq.port}`;
  if (tab.vncReq) return `${tab.vncReq.host}:${tab.vncReq.port}`;
  if (tab.rdpReq) return `${tab.rdpReq.username ? `${tab.rdpReq.username}@` : ""}${tab.rdpReq.host}:${tab.rdpReq.port}`;
  if (tab.serial) return `${tab.serial.port} @ ${tab.serial.baud}`;
  if (tab.telnet) return `${tab.telnet.host}:${tab.telnet.port}`;
  return tab.shell ?? tr("terminal.defaultShell");
}

export function setTabColor(tab: Tab, color: ProfileColor | null): void {
  tab.color = color;
}

/** This tab's own color first, then its profile's */
export const tabColor = (tab: Tab): ProfileColor | undefined => tab.color ?? tabProfile(tab)?.color ?? undefined;

/** Color tag for a specific pane (its own profile's color, falling back to the tab's color) */
export const paneColor = (tab: Tab, pane: Pane): ProfileColor | undefined => {
  const pid = pane.source && pane.source.kind !== "local" ? pane.source.profileId : null;
  const prof = pid ? app.profiles.find((p) => p.id === pid) : null;
  return prof?.color ?? tabColor(tab);
};

/** Red-tagged panes (production) are excluded from auto-join in Multi-Exec and get extra paste protection */
export const isProdPane = (tab: Tab, pane: Pane): boolean => paneColor(tab, pane) === "red";

export function setTabBell(tab: Tab, on: boolean): void {
  tab.bell = on;
}

/** Mute or unmute notifications for a single pane (saved with the session) */
export function setPaneMuted(pane: Pane, muted: boolean): void {
  pane.muted = muted ? true : undefined;
}

/** Whether notifications are muted for this pane (either per-pane or legacy tab-level mute) */
export const isPaneMuted = (tab: Tab, pane?: Pane): boolean => !!(pane?.muted || tab.muted);

// Desktop tab state changes go through here: a component mutating its `tab` prop in place
// triggers Svelte's ownership_invalid_mutation warning.
export function setDesktopViewOnly(tab: Tab, viewOnly: boolean): void {
  tab.desktopOverrides = { ...tab.desktopOverrides, viewOnly };
  if (tab.rdpReq) tab.rdpReq.viewOnly = viewOnly;
  if (tab.vncReq) tab.vncReq.viewOnly = viewOnly;
  if (tab.vncMeta) tab.vncMeta = { ...tab.vncMeta, viewOnly };
}

export function setDesktopSize(tab: Tab, width: number, height: number): void {
  if (tab.vncMeta) tab.vncMeta = { ...tab.vncMeta, width, height };
}

export function setDesktopOverrides(tab: Tab, patch: NonNullable<Tab["desktopOverrides"]>): void {
  tab.desktopOverrides = { ...tab.desktopOverrides, ...patch };
  if (tab.rdpReq && patch.clipboard !== undefined) tab.rdpReq.clipboard = patch.clipboard;
}

/** What reopens a tab: its source and name (no secrets: req/ftpReq/s3Req/webdavReq never hold one) */
type LaunchParams = Pick<Tab, "kind" | "title" | "shell" | "req" | "offerSave" | "serial" | "telnet" | "ftpReq" | "s3Req" | "webdavReq" | "vncReq" | "rdpReq"> & {
  localCwd?: string | null;
};

/** Opens the same shell or the same server in a new tab (from the saved profile if any); returns the new tab */
function relaunch(src: LaunchParams): Tab | undefined {
  const before = app.tabs.length;
  const saved = tabProfile(src);
  if (src.kind === "local") {
    const created = addTab({ kind: "local", title: src.title, shell: src.shell });
    if (src.localCwd && created.panes[0]) created.panes[0].localCwd = src.localCwd;
  } else if (src.kind === "telnet" && src.telnet) addTab({ kind: "telnet", title: src.title, telnet: { ...src.telnet } });
  else if (src.kind === "serial" && src.serial) addTab({ kind: "serial", title: src.title, serial: { ...src.serial } });
  // Every other kind with a saved profile reopens from it (its current settings); otherwise from the request
  else if (saved) void openProfile(saved, src.kind === "sftp" ? "sftp" : "ssh");
  else if (src.kind === "ftp" && src.ftpReq) void connectFtpTab(addTab({ kind: "ftp", title: src.title, ftpReq: { ...src.ftpReq } }));
  else if (src.kind === "s3" && src.s3Req) void connectS3Tab(addTab({ kind: "s3", title: src.title, s3Req: { ...src.s3Req } }));
  else if (src.kind === "webdav" && src.webdavReq)
    void connectWebDavTab(addTab({ kind: "webdav", title: src.title, webdavReq: { ...src.webdavReq } }));
  else if (src.kind === "vnc" && src.vncReq) void connectVncTab(addTab({ kind: "vnc", title: src.title, vncReq: { ...src.vncReq } }));
  else if (src.kind === "rdp" && src.rdpReq) void connectRdpTab(addTab({ kind: "rdp", title: src.title, rdpReq: { ...src.rdpReq } }));
  else if ((src.kind === "ssh" || src.kind === "sftp") && src.req)
    void connectTab(addTab({ kind: src.kind, title: src.title, req: { ...src.req }, offerSave: src.offerSave }));
  // The tab is added synchronously, the connection follows
  return app.tabs.length > before ? app.tabs[app.tabs.length - 1] : undefined;
}

/**
 * A serial device opens in one tab only, so serial tabs are not duplicated. A connected SSH tab opens its copy as a
 * new shell channel on the same connection: no new login or 2FA prompt (the shared connection closes with its last tab).
 */
export function duplicateTab(tab: Tab): void {
  if (tab.kind === "serial") return;
  const title = tab.autoTitle ?? tab.title;
  if (tab.kind === "ssh" && tab.connId && app.connections[tab.connId]?.status === "connected") {
    addTab({ kind: "ssh", title, req: tab.req && { ...tab.req }, connId: tab.connId, offerSave: tab.offerSave });
    return;
  }
  const fp = focusedPane(tab) ?? tab.panes[0];
  const localCwd = tab.kind === "local" && fp && isLocalPane(tab, fp) && !fp.remoteHost ? fp.localCwd ?? null : null;
  relaunch({ ...tab, title, localCwd });
}

// ---- Reopening closed tabs ----

const MAX_CLOSED = 10;
export type ClosedTab = LaunchParams & { projectSpace?: boolean; renamed: boolean; color: ProfileColor | null };
const closedTabs = $state<ClosedTab[]>([]);
/** Tab id → what it was reopened from */
const reopened = new Map<string, ClosedTab>();
export const closedTabCount = (): number => closedTabs.length;

type SecretField = "secret" | "saveSecret" | "jumpSecrets" | "proxySecret" | "saveProxySecret";

/** Request without its secret fields (the key itself is left out, not set to null) */
function noSecrets<T extends object>(r: T | null | undefined): T | null {
  if (!r) return null;
  const { secret: _, saveSecret: __, jumpSecrets: ___, proxySecret: ____, saveProxySecret: _____, ...rest } = r as T &
    Partial<Record<SecretField, unknown>>;
  return rest as T;
}

/** What reopens the tab; it also goes into History, so it holds no secrets */
function closedSnapshot(tab: Tab): ClosedTab {
  const { kind, shell, req, offerSave, serial, telnet, ftpReq, s3Req, webdavReq, vncReq, rdpReq } = $state.snapshot(tab);
  const title = tab.renamed ? tab.title : (tab.autoTitle ?? tab.title);
  const fp = focusedPane(tab) ?? tab.panes[0];
  const localCwd = kind === "local" && fp && isLocalPane(tab, fp) && !fp.remoteHost ? fp.localCwd ?? null : null;
  return {
    kind,
    title,
    shell,
    ...(localCwd ? { localCwd } : {}),
    ...(tab.projectSpace ? { projectSpace: true } : {}),
    req: noSecrets(req),
    offerSave,
    serial,
    telnet,
    ftpReq: noSecrets(ftpReq),
    s3Req: noSecrets(s3Req),
    webdavReq: noSecrets(webdavReq),
    vncReq: noSecrets(vncReq),
    rdpReq: noSecrets(rdpReq),
    renamed: !!tab.renamed,
    color: tab.color ?? null,
  };
}

function pushClosed(snapshot: ClosedTab): void {
  closedTabs.push(snapshot);
  if (closedTabs.length > MAX_CLOSED) closedTabs.shift();
}

function rememberClosed(tab: Tab): void {
  if (tab.kind !== "forwards") pushClosed(closedSnapshot(tab));
}

/** Closes a tab that never connected. One that was reopened can be reopened again: the next try is not an older tab */
export function closeUnconnected(tab: Tab): void {
  const again = reopened.get(tab.id);
  closeTab(tab.id, false);
  if (again) pushClosed(again);
}

/** Opens the most recently closed tab again with the same source, name and color */
export function reopenClosedTab(): void {
  const src = closedTabs.pop();
  if (!src) return void toast(tr("tabs.noClosedTabs"));
  const tab = reopenTab(src);
  if (tab) reopened.set(tab.id, src);
}

/** After a terminal closed: a new shell in the same place (what ran in it is gone) */
function offerReopen(run: () => void): void {
  toast(tr("terminal.closed"), "info", UNDO_MS, { label: tr("terminal.reopenClosed"), run });
}

/** Opens a closed tab from its snapshot (reopen shortcut, History); secrets are asked for as usual */
export function reopenTab(snapshot: ClosedTab): Tab | undefined {
  const src: ClosedTab = {
    ...snapshot,
    req: snapshot.req && { ...snapshot.req, secret: null, saveSecret: false },
    ftpReq: snapshot.ftpReq && { ...snapshot.ftpReq, secret: null, saveSecret: false },
    s3Req: snapshot.s3Req && { ...snapshot.s3Req, secret: null, saveSecret: false },
    webdavReq: snapshot.webdavReq && { ...snapshot.webdavReq, secret: null, saveSecret: false },
    vncReq: snapshot.vncReq && { ...snapshot.vncReq, secret: null, saveSecret: false },
    rdpReq: snapshot.rdpReq && { ...snapshot.rdpReq, secret: null, saveSecret: false },
  };
  const tab = relaunch(src);
  if (!tab) return;
  if (src.projectSpace === true && tab.kind === "local") tab.projectSpace = true;
  if (src.renamed) renameTab(tab.id, src.title);
  if (src.color) tab.color = src.color;
  return tab;
}

export const inProjects = (tab: Tab): boolean =>
  !tabWindow && tab.kind === "local" && !!tab.projectSpace && !tab.pinned;

let lastProjectId = $state<string | null>(null);
$effect.root(() => {
  $effect(() => {
    void settings.programTabTitle;
    untrack(() => app.tabs.forEach(syncTitle));
  });
  $effect(() => {
    const tab = activeTab();
    if (tab && inProjects(tab)) lastProjectId = tab.id;
  });
});

// Only the tab strip is merged: terminal components keep their identity and order.
const stripTabs = $derived.by(() => {
  const byId = new Map(app.tabs.map((tab) => [tab.id, tab]));
  const ordered = app.order.map((id) => byId.get(id)).filter((tab) => tab !== undefined);
  const projects = ordered.filter(inProjects);
  const current = projects.find((tab) => tab.id === app.activeId)
    ?? projects.find((tab) => tab.id === lastProjectId) ?? projects[0];
  const tabs = ordered.filter((tab) => !inProjects(tab) || tab === projects[0]);
  if (current) tabs[tabs.indexOf(projects[0])] = current;
  return { tabs, projects };
});

export const tabStrip = () => stripTabs;

export function hideProjectSpace(): void {
  const tabs = stripTabs.tabs;
  const i = tabs.findIndex((tab) => tab.id === app.activeId && inProjects(tab));
  if (i >= 0) app.activeId = (tabs[i - 1] ?? tabs[i + 1])?.id ?? null;
}

export function cycleTab(dir: 1 | -1): void {
  const tabs = stripTabs.tabs;
  const n = tabs.length;
  if (!n) return;
  const i = tabs.findIndex((tab) => tab.id === app.activeId);
  app.activeId = tabs[i < 0 ? (dir > 0 ? 0 : n - 1) : (i + dir + n) % n].id;
}

const pinnedCount = $derived(app.tabs.filter((tab) => tab.pinned).length);

export function toggleTabPin(id: string): void {
  const tab = app.tabs.find((t) => t.id === id);
  if (!tab) return;
  // Before pinning, move the tab to the end of its own group that faces the shared boundary.
  moveTab(app.order.indexOf(id), tab.pinned ? pinnedCount - 1 : pinnedCount);
  tab.pinned = !tab.pinned;
}

export function tabDropIndex(from: number, to: number): number {
  return from < pinnedCount ? Math.min(to, pinnedCount - 1) : Math.max(to, pinnedCount);
}

export function moveTab(from: number, to: number): void {
  if (from < 0 || from >= app.order.length || to < 0 || to >= app.order.length) return;
  to = tabDropIndex(from, to);
  if (from === to) return;
  const [id] = app.order.splice(from, 1);
  app.order.splice(to, 0, id);
}

/** Moves the active tab one place back (-1) or forward (1) in the tab bar; no wrap-around */
export function moveActiveTab(dir: 1 | -1): void {
  const tabs = stripTabs.tabs;
  const i = tabs.findIndex((tab) => tab.id === app.activeId);
  const target = tabs[i + dir];
  if (i < 0 || !target || inProjects(tabs[i])) return;
  const to = inProjects(target) ? stripTabs.projects[0] : target;
  moveTab(app.order.indexOf(tabs[i].id), app.order.indexOf(to.id));
}

export function tabStatus(tab: Tab): Status | null {
  if (tab.kind === "forwards") return null;
  if (tab.kind === "local" || tab.kind === "serial" || tab.kind === "telnet") {
    if (tab.kind !== "local" && tab.panes.some((p) => p.opening)) return "connecting";
    return tab.panes.every((p) => p.exited) ? "closed" : "connected";
  }
  if (tab.connecting) return "connecting";
  return tab.connId && app.connections[tab.connId]?.status === "connected" ? "connected" : "closed";
}

// ---- Panes ----

/** A new pane using the tab's source needs the SSH tab to be connected; a pane with its own source doesn't */
const canSplit = (tab: Tab, ownSource = false): boolean => {
  if (tab.kind !== "local" && tab.kind !== "ssh") return false;
  if (!ownSource && tab.kind === "ssh" && tabStatus(tab) !== "connected") {
    toast(tr("session.splitNeedsConnection"));
    return false;
  }
  return true;
};

const addPane = (tab: Tab, at = tab.panes.length, init: Partial<Pane> = {}): Pane => {
  const current = focusedPane(tab);
  tab.panes.splice(at, 0, { ...newPane(current ? current.joined : !app.multiExec), ...init });
  return tab.panes[at]; // reactive proxy
};

/** Panes that don't fit the layout are hidden but not closed (shells keep running); order is kept, a larger layout brings them back */
export const visibleCount = (tab: Tab): number => Math.min(tab.panes.length, capacity(tab.layout));
export const hiddenPanes = (tab: Tab): Pane[] => tab.panes.slice(capacity(tab.layout));

/**
 * Opens a new pane: into an empty grid cell if any, otherwise grows in the requested direction; with no room there, moves to a larger grid.
 * With hidden panes, the new pane goes into the first new cell (not behind the hidden ones).
 */
export function splitPane(tab: Tab, orientation?: "row" | "col", init: Partial<Pane> = {}): Pane | undefined {
  if (tab.kind !== "local" && tab.kind !== "ssh") return;
  const n = tab.panes.length;
  if (n >= MAX_PANES) return void toast(tr("session.maxPanes", { max: MAX_PANES }));
  // A plain split of a local pane opens in its folder with its shell (even before CWD is reported)
  const from = focusedPane(tab);
  if (!init.source && !init.connecting && from && isLocalPane(tab, from)) {
    init = {
      ...(from.source ? { source: $state.snapshot(from.source) } : {}),
      ...(from.localCwd && !from.remoteHost ? { localCwd: from.localCwd } : {}),
      ...init,
    };
  }
  if (!canSplit(tab, !!init.source || !!init.connecting)) return;
  const at = Math.min(n, capacity(tab.layout));
  grow(tab, orientation);
  const p = addPane(tab, at, init);
  tab.focusedPane = p.id;
  tab.zoomed = null;
  syncTitle(tab);
  return p;
}

/** Makes room for one more pane: a full grid grows in the requested direction; with no room there, moves to a larger grid */
function grow(tab: Tab, orientation?: "row" | "col"): void {
  const l = tab.layout;
  const n = tab.panes.length;
  if (n < capacity(l)) return;
  const dir = orientation ?? (l.cols === 1 && l.rows > 1 ? "col" : "row");
  if (dir === "row" && l.rows === 1 && l.cols < MAX_LINE) tab.layout = { cols: l.cols + 1, rows: 1 };
  else if (dir === "col" && l.cols === 1 && l.rows < MAX_LINE) tab.layout = { cols: 1, rows: l.rows + 1 };
  else tab.layout = gridFor(n + 1);
  tab.sizes = null;
}

/**
 * Switches to a preset layout: hidden panes come back first, new panes open in the remaining empty cells.
 * In a smaller layout extra panes are hidden, not closed. The focused pane always stays visible;
 * if cell is given, it moves to that cell.
 */
export function setLayout(tab: Tab, layout: Layout, cell?: number): void {
  const cap = capacity(layout);
  if (tab.panes.length < cap && !canSplit(tab)) return;
  tab.layout = { ...layout };
  tab.sizes = null;
  tab.zoomed = null;
  const active = focusedPane(tab);
  const localInherit: Partial<Pane> =
    active && isLocalPane(tab, active) && !active.remoteHost
      ? {
          ...(active.source ? { source: $state.snapshot(active.source) } : {}),
          ...(active.localCwd ? { localCwd: active.localCwd } : {}),
        }
      : {};
  while (tab.panes.length < cap) addPane(tab, tab.panes.length, localInherit);
  const from = tab.panes.findIndex((p) => p.id === tab.focusedPane);
  const to = cell ?? Math.min(from, cap - 1);
  if (from >= 0 && to >= 0 && to < cap && to !== from) {
    const [p] = tab.panes.splice(from, 1);
    tab.panes.splice(to, 0, p);
  }
}

/** Brings a hidden pane into the focused pane's cell; the focused pane is hidden in its place */
export function showPane(tab: Tab, pane: Pane): void {
  const i = tab.panes.indexOf(pane);
  if (i < 0) return;
  const cap = capacity(tab.layout);
  if (tab.zoomed && tab.zoomed !== pane.id) tab.zoomed = null;
  if (i < cap) return focusPane(tab, pane);
  const f = tab.panes.findIndex((p) => p.id === tab.focusedPane);
  const j = f >= 0 && f < cap ? f : cap - 1;
  [tab.panes[i], tab.panes[j]] = [tab.panes[j], tab.panes[i]];
  tab.focusedPane = pane.id;
  tab.zoomed = null;
  syncTitle(tab);
}

/** Closes hidden panes after confirmation (processes in them end) */
export async function closeHiddenPanes(tab: Tab): Promise<void> {
  const hidden = hiddenPanes(tab);
  const count = hidden.length;
  if (!count) return;
  // Pane connections closing with them may carry transfers or unsaved edits: that warning wins
  const work = pendingWork(connsClosedWith([], hidden));
  const ok = work
    ? await confirmLive(true, work)
    : await ask<boolean>({
        type: "confirm",
        title: tr("terminal.closeHiddenTitle"),
        body: tr("terminal.closeHiddenBody", { count }),
        action: tr("terminal.closeHiddenAction"),
      });
  if (!ok || !app.tabs.includes(tab)) return;
  // Those the question was about and that are still hidden: the layout may have changed meanwhile
  const now = hiddenPanes(tab);
  for (const p of hidden) if (now.includes(p)) closePane(tab, p.id);
}

/** Closing the last pane asks as for closing the whole tab. `reopenToast`: offer to open the closed terminal again */
export async function requestClosePane(tab: Tab, paneId: string, reopenToast = inProjects(tab)): Promise<void> {
  const pane = tab.panes.find((p) => p.id === paneId);
  if (!pane) return;
  const ok =
    tab.panes.length <= 1
      ? await confirmCloseTabs([tab])
      : await confirmLive(livePane(pane), pendingWork(connsClosedWith([], [pane])), hasAgent(pane));
  // The tab or pane may have closed while waiting for confirmation
  if (!ok || !app.tabs.includes(tab) || !tab.panes.includes(pane)) return;
  const cwd = isLocalPane(tab, pane) && !pane.remoteHost ? pane.localCwd : null;
  const shell = effectivePaneShell(tab, pane);
  const space = inProjects(tab);
  closePane(tab, paneId);
  if (!reopenToast) return;
  if (!app.tabs.includes(tab)) {
    const src = closedTabs.at(-1);
    if (src)
      offerReopen(() => {
        // Ctrl+Shift+Y may have reopened it already, or the vault reset dropped it
        const i = closedTabs.indexOf(src);
        if (i < 0) return void toast(tr("tabs.noClosedTabs"));
        closedTabs.splice(i, 1);
        reopenTab(src);
      });
  } else if (cwd) offerReopen(() => openLocalIn(shell, cwd, space));
}

export function closePane(tab: Tab, paneId: string): void {
  if (tab.panes.length <= 1) return closeTab(tab.id);
  cancelPaneCommand(paneId);
  stopWaiting(paneId);
  app.focusSeq++;
  const at = tab.panes.findIndex((p) => p.id === paneId);
  const conn = paneConn(tab.panes[at]);
  tab.panes = tab.panes.filter((p) => p.id !== paneId);
  if (conn) releaseConn(conn);
  // The pane that takes its place, else the one before it
  if (tab.focusedPane === paneId) tab.focusedPane = tab.panes[Math.min(at, tab.panes.length - 1)].id;
  if (tab.zoomed === paneId) tab.zoomed = null;
  // If there is a hidden pane the next one becomes visible; the layout shrinks only when cells empty
  const next = shrink(tab.layout, tab.panes.length);
  if (tab.panes.length < capacity(tab.layout) && !sameLayout(next, tab.layout)) {
    tab.layout = next;
    tab.sizes = null;
  }
  syncTitle(tab);
}

/** Temporarily maximizes the focused pane to the whole area / restores it */
export function toggleZoom(tab: Tab): void {
  if (tab.panes.length < 2 && !tab.zoomed) return;
  tab.zoomed = tab.zoomed ? null : tab.focusedPane;
}

export const resetPaneSizes = (tab: Tab): void => {
  tab.sizes = null;
};

/** Column or row ratios (equal if not saved) */
export function trackSizes(tab: Tab, axis: "cols" | "rows"): number[] {
  const n = tab.layout[axis];
  const s = tab.sizes?.[axis];
  return s?.length === n ? s : Array(n).fill(1 / n);
}

/** Dragging a divider changes the ratio of two neighboring columns/rows; each keeps at least 10% */
export function resizePanes(tab: Tab, axis: "cols" | "rows", index: number, delta: number): void {
  const sizes = [...trackSizes(tab, axis)];
  if (index < 0 || index >= sizes.length - 1) return;
  const total = sizes[index] + sizes[index + 1];
  const min = Math.min(0.1, total / 2);
  const a = Math.min(total - min, Math.max(min, sizes[index] + delta));
  sizes[index] = a;
  sizes[index + 1] = total - a;
  tab.sizes = { cols: trackSizes(tab, "cols"), rows: trackSizes(tab, "rows"), [axis]: sizes };
}

// State changes live here so components don't mutate props directly
export const focusPane = (tab: Tab, pane: Pane): void => {
  tab.focusedPane = pane.id;
  if (pane.unread) pane.unread = false;
  syncTitle(tab);
};
/**
 * Activates the next pane (after the focused one, across tabs, then the other windows, wrapping) whose agent is in the
 * given state.
 * Returns false when there is none.
 */
export function focusNextAgent(state: AgentState): boolean {
  const others = [...otherWindows.values()].filter((w) => (state === "idle" ? 0 : state === "blocked" ? w.waiting : w[state])).length;
  const all = app.order.flatMap((id) => {
    const tab = app.tabs.find((t) => t.id === id);
    return tab ? tab.panes.map((pane) => ({ tab, pane })) : [];
  });
  const cur = activeTab();
  const start = all.findIndex((x) => x.tab === cur && x.pane.id === cur.focusedPane);
  for (let k = 1; k <= all.length; k++) {
    const { tab, pane } = all[(start + k) % all.length];
    if (pane.agent?.state !== state) continue;
    // Past the last one here: every other window gets its turn before the round starts again
    if (start + k >= all.length && elsewhere < others) break;
    elsewhere = 0;
    jumpToPane(tab, pane);
    return true;
  }
  elsewhere++;
  return state !== "idle" && focusOtherWaitingWindow(state);
}
/** Other windows focusNextAgent showed since the last agent in this one */
let elsewhere = 0;

/**
 * Shows the pane like an agent jump: Ctrl+Shift+Backspace returns to where it started. zoom (Projects view): true shows
 * the pane alone when its tab shows more than one, false shows the whole tab; without it the zoom is left as it is.
 */
export function jumpToPane(tab: Tab, pane: Pane, zoom?: boolean): void {
  const cur = activeTab();
  if (cur && (cur !== tab || cur.focusedPane !== pane.id)) jumpedFrom = { tabId: cur.id, paneId: cur.focusedPane };
  revealPane(tab, pane);
  if (zoom !== undefined) tab.zoomed = zoom && visibleCount(tab) > 1 ? pane.id : null;
}

/** Opens the sidebar on the Projects view and moves focus to its filter */
export function showProjects(): void {
  app.sidebarOpen = true;
  app.sidebarView = "projects";
  void tick().then(() => document.getElementById("projects-filter")?.focus());
}

/** The sessions view with the focus in its search or in Quick connect */
export function showSessions(field: "sessions-search" | "quick-connect"): void {
  app.sidebarOpen = true;
  app.sidebarView = "connections";
  void tick().then(() => document.getElementById(field)?.focus());
}

/** Where the last agent jump started; jumping back swaps it with the current place, so a second jump back returns */
let jumpedFrom: { tabId: string; paneId: string } | null = null;

/** Whether a jump back has somewhere to go (read when the palette opens; not reactive) */
export const canJumpBack = (): boolean =>
  !!app.tabs.find((t) => t.id === jumpedFrom?.tabId)?.panes.some((p) => p.id === jumpedFrom?.paneId);

export function jumpBack(): boolean {
  const tab = app.tabs.find((t) => t.id === jumpedFrom?.tabId);
  const pane = tab?.panes.find((p) => p.id === jumpedFrom?.paneId);
  const cur = activeTab();
  if (!tab || !pane) return false;
  jumpedFrom = cur ? { tabId: cur.id, paneId: cur.focusedPane } : null;
  revealPane(tab, pane);
  return true;
}

/** Activates the tab and focuses the pane, bringing it out of a hidden cell or another pane's zoom */
export function revealPane(tab: Tab, pane: Pane): void {
  // Closed or moved away since the caller listed it (an open menu)
  if (!app.tabs.some((x) => x.id === tab.id)) return;
  app.activeId = tab.id;
  showPane(tab, pane);
  if (pane.unread) pane.unread = false;
  app.focusSeq++;
}
/**
 * vertical: one row up/down within the grid column (wrapping, skipping empty cells); in the main-pane layout it walks in order.
 * Panes fill the grid row by row.
 */
export function focusAdjacentPane(tab: Tab, delta: number, vertical = false): void {
  if (tab.zoomed) return;
  const n = visibleCount(tab);
  if (n <= 1) return;
  const i = tab.panes.findIndex((p) => p.id === tab.focusedPane);
  let next = i < 0 ? 0 : (((i + delta) % n) + n) % n;
  if (i >= 0 && vertical && !tab.layout.main) {
    const cells = tab.layout.cols * tab.layout.rows;
    next = i;
    for (let k = 0; k < tab.layout.rows; k++) {
      next = (next + delta * tab.layout.cols + cells) % cells;
      if (next < n) break;
    }
  }
  tab.focusedPane = tab.panes[next].id;
  if (tab.panes[next].unread) tab.panes[next].unread = false;
  syncTitle(tab);
}
const earlyTermExits = new Map<string, TermExitEvent>();
/** The same for Telnet servers that echo from the start */
const earlyEchoes = new Map<string, boolean>();
/** Fallback wait (ms) before writing a queued command if the shell sends neither OSC 133;A nor initial output */
export const COMMAND_READY_FALLBACK_MS = 1200;
/** Short settle delay (ms) after first non-prompt output so a prompt/OSC 133;A right after a banner can land first */
export const COMMAND_OUTPUT_SETTLE_MS = 150;

interface PendingCommand {
  command: string;
  termId: string | null;
  timer: ReturnType<typeof setTimeout> | null;
  onError?: (err: unknown) => void;
}
/** Pane id → a command waiting for the shell's first prompt (OSC 133;A) or initial output before being written */
const pendingCommands = new Map<string, PendingCommand>();
/** Panes whose shell has already signalled prompt readiness or initial output */
const paneShellReady = new Set<string>();

function flushPaneCommand(paneId: string): void {
  const entry = pendingCommands.get(paneId);
  if (!entry || !entry.termId) return;
  if (entry.timer !== null) clearTimeout(entry.timer);
  pendingCommands.delete(paneId);
  api.termWrite(entry.termId, `${entry.command}\r`).catch((e) => entry.onError?.(e));
}

function schedulePaneCommand(paneId: string, delayMs: number): void {
  const entry = pendingCommands.get(paneId);
  if (!entry || !entry.termId) return;
  if (entry.timer !== null) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => flushPaneCommand(paneId), delayMs);
}

/**
 * Queues a command to be written to the pane's shell once it reports prompt readiness (OSC 133;A) or initial output,
 * with a short fallback timeout. If the shell is already ready, writes immediately.
 */
export function queuePaneCommand(pane: Pane, command: string, onError?: (err: unknown) => void): void {
  const termId = pane.termId ?? null;
  if (termId && paneShellReady.has(pane.id)) {
    api.termWrite(termId, `${command}\r`).catch((e) => onError?.(e));
    return;
  }
  const prev = pendingCommands.get(pane.id);
  if (prev?.timer != null) clearTimeout(prev.timer);
  pendingCommands.set(pane.id, { command, termId, timer: null, onError });
  if (termId) schedulePaneCommand(pane.id, COMMAND_READY_FALLBACK_MS);
}

/** Signals that a pane's shell reached a prompt (OSC 133;A) or emitted initial output, flushing any queued command. */
export function notifyPaneReady(pane: Pane, kind: "prompt" | "output" = "prompt"): void {
  if (kind === "prompt") {
    paneShellReady.add(pane.id);
    const entry = pendingCommands.get(pane.id);
    if (entry) {
      if (!entry.termId && pane.termId) entry.termId = pane.termId;
      if (entry.termId) flushPaneCommand(pane.id);
    }
    return;
  }
  if (paneShellReady.has(pane.id)) return;
  paneShellReady.add(pane.id);
  const entry = pendingCommands.get(pane.id);
  if (entry) {
    if (!entry.termId && pane.termId) entry.termId = pane.termId;
    if (entry.termId) schedulePaneCommand(pane.id, COMMAND_OUTPUT_SETTLE_MS);
  }
}

/** Cancels any queued command and clears readiness state for a closed/reset pane; true when a command was queued */
export function cancelPaneCommand(paneId: string): boolean {
  const entry = pendingCommands.get(paneId);
  if (entry?.timer != null) clearTimeout(entry.timer);
  pendingCommands.delete(paneId);
  paneShellReady.delete(paneId);
  return !!entry;
}

/** autoLogging: the backend already records this shell (the profile's "Log sessions automatically") */
export const setPaneTerm = (pane: Pane, termId: string, autoLogging = false): void => {
  pane.termId = termId;
  pane.opening = false;
  pane.serverEcho = earlyEchoes.get(termId) ?? false;
  earlyEchoes.delete(termId);
  const entry = pendingCommands.get(pane.id);
  if (entry) {
    entry.termId = termId;
    if (paneShellReady.has(pane.id)) flushPaneCommand(pane.id);
    else schedulePaneCommand(pane.id, COMMAND_READY_FALLBACK_MS);
  }
  if (autoLogging) Object.assign(pane, { logging: true, logPath: null, logId: null });
  if (earlyTermExits.has(termId)) {
    const { code, reason } = earlyTermExits.get(termId)!;
    earlyTermExits.delete(termId);
    endSessionLog(pane);
    markExited(pane, code, reason);
  } else if (!autoLogging && pane.manualLog) void continueSessionLog(pane, termId, pane.manualLog);
};
export const setOpening = (pane: Pane): void => {
  pane.opening = true;
};
export const setJoined = (pane: Pane, joined: boolean): void => {
  pane.joined = joined;
  const tab = app.tabs.find((t) => t.panes.includes(pane));
  pane.joinedAs = joined && tab ? paneKey(tab, pane) : undefined;
};
export const toggleSidePanel = (tab: Tab): void => {
  tab.sidePanel = !tab.sidePanel;
};
export const setPanelGoTo = (tab: Tab, request: Tab["panelGoTo"]): void => {
  tab.panelGoTo = request;
};
export const dismissSaveOffer = (tab: Tab): void => {
  tab.offerSave = false;
};
export const setPaneCwd = (pane: Pane, cwd: string): void => {
  pane.cwd = cwd;
};
/** A local shell's report; writes only on a change (shells report at every prompt). cwd null keeps the last folder */
export function setLocalCwd(pane: Pane, cwd: string | null, remoteHost: string | null): void {
  if (cwd !== null && pane.localCwd !== cwd) pane.localCwd = cwd;
  if ((pane.remoteHost ?? null) !== remoteHost) pane.remoteHost = remoteHost;
}
/** Whether the pane runs a local shell (its own source, else the tab's) */
export const isLocalPane = (tab: Tab, pane: Pane): boolean => (pane.source ? pane.source.kind === "local" : tab.kind === "local");
/** The local shell id a pane runs; null for the default shell or a pane that is not local */
export const paneShell = (tab: Tab, pane: Pane): string | null =>
  pane.source ? (pane.source.kind === "local" ? pane.source.shell : null) : tab.kind === "local" ? tab.shell : null;
/** Rust uses the first shell for a session opened with null. Later changes of the preference do not affect a running session. */
export const effectivePaneShell = (tab: Tab, pane: Pane): string | null =>
  paneShell(tab, pane) ?? (isLocalPane(tab, pane) ? (app.shells[0]?.id ?? null) : null);
export function toggleFollow(tab: Tab): void {
  tab.follow = !tab.follow;
  writeStore(FOLLOW_KEY, tab.follow ? "1" : "0"); // new tabs use the last choice
}

export const focusedPane = (tab: Tab): Pane | undefined => tab.panes.find((p) => p.id === tab.focusedPane);

/** Installs the OSC 7 hook in the shell (only on user request): the given pane, else the tab's focused one */
export function enableCwdReport(tab: Tab, pane?: Pane): void {
  const p = pane ?? focusedPane(tab);
  if (p?.termId) api.termWrite(p.termId, OSC7_HOOK).catch((e) => toast(errorText(e), "error"));
}

/**
 * The profile's "Follow the terminal folder automatically" (SSH only): the hook goes into each new shell of the
 * profile, before its startup command, unless the shell already reports its folder.
 */
export function autoCwdReport(tab: Tab, pane: Pane, termId: string): void {
  const src = pane.source;
  const profileId = src ? src.kind === "ssh" && src.profileId : tab.kind === "ssh" && tab.req?.profileId;
  if (!profileId || pane.cwd || !app.profiles.find((p) => p.id === profileId)?.followCwd) return;
  api.termWrite(termId, OSC7_HOOK).catch(() => {});
}

/** Switches the focused pane to the file panel's folder (only the focused pane, even with broadcast input on) */
export function cdFocusedPane(tab: Tab, path: string): void {
  const p = focusedPane(tab);
  if (!p?.termId || p.cwd === path) return; // the terminal is already there: avoid a follow loop
  if (unsafeForTerminal(path)) return toast(tr("session.unsafeFolder"), "error");
  api.termWrite(p.termId, cdLine(path)).catch((e) => toast(errorText(e), "error"));
}

export function markExited(p: Pane, code: number | null, reason: string | null = null): void {
  cancelPaneCommand(p.id);
  p.termId = null;
  p.exited = true;
  p.opening = false;
  p.exitCode = code;
  p.exitReason = reason;
  // A program that ends without clearing its progress must not leave the bar on the tab
  p.progress = null;
  endAgentWork(p);
}

// ---- Agent status: OSC 7501 records per pane, not reactive and never saved; pane.agent is derived from them ----

const agentRecords = new Map<string, StatusRecords>();
type AgentTransitionHook = (pane: Pane, prev: AgentState | null, next: AgentState | null) => void;
const agentTransitionHooks = new Set<AgentTransitionHook>();
const agentForgetHooks = new Set<(paneId: string) => void>();
const paneMovedHooks = new Set<(oldId: string, newId: string) => void>();

/** Subscribes to pane agent state transitions (e.g. for read-only review snapshots) */
export function onAgentTransition(fn: AgentTransitionHook): () => void {
  agentTransitionHooks.add(fn);
  return () => agentTransitionHooks.delete(fn);
}

/** Subscribes to pane agent cleanup when a pane's terminal is disposed */
export function onAgentForget(fn: (paneId: string) => void): () => void {
  agentForgetHooks.add(fn);
  return () => agentForgetHooks.delete(fn);
}

/** Subscribes to intra-window pane moves (old paneId → new paneId) so linked state migrates cleanly */
export function onPaneMoved(fn: (oldId: string, newId: string) => void): () => void {
  paneMovedHooks.add(fn);
  return () => paneMovedHooks.delete(fn);
}

/** Writes pane.agent only when what is shown changes: programs repeat the same report many times a second */
function setAgent(pane: Pane, next: PaneAgent | null): boolean {
  const prev = pane.agent ?? null;
  const same = (a: PaneAgent, b: PaneAgent) =>
    a.state === b.state &&
    a.app === b.app &&
    a.kind === b.kind &&
    a.msg === b.msg &&
    a.source === b.source &&
    a.ended === b.ended;
  if (prev === next || (prev && next && same(prev, next))) return false;
  pane.agent = prev && next && prev.state === next.state ? { ...next, since: prev.since } : next;
  if (next && next.state !== "idle" && next.state !== prev?.state) {
    const cur = activeTab();
    const focused =
      cur?.panes.some((p) => p.id === pane.id) &&
      cur.focusedPane === pane.id &&
      (typeof document === "undefined" || document.hasFocus());
    if (!focused) pane.unread = true;
  }
  const prevState = prev?.state ?? null;
  const nextState = pane.agent?.state ?? null;
  if (prevState !== nextState) {
    for (const fn of agentTransitionHooks) fn(pane, prevState, nextState);
  }
  return true;
}

const syncAgent = (pane: Pane): boolean => setAgent(pane, recordsAgent(agentRecords.get(pane.id)));

/** Applies an OSC 7501 report; true if the pane's agent changed */
export function applyStatusReport(pane: Pane, report: StatusReport): boolean {
  let records = agentRecords.get(pane.id);
  if (!records) agentRecords.set(pane.id, (records = new Map()));
  applyReport(records, report);
  if (!records.size) agentRecords.delete(pane.id);
  return syncAgent(pane);
}

/**
 * A new shell prompt (OSC 133;A) or the process exited: the program is gone. Its records go (one that exited without
 * clearing must not stay "Ready" and hide long-command results), except an unseen done/error, which stays until input.
 */
export function endAgentWork(pane: Pane): void {
  const records = agentRecords.get(pane.id);
  if (!records) {
    const a = pane.agent;
    if (a && (a.source === "process" || a.source === "signal")) {
      if (a.state === "done" || a.state === "error") {
        if (!a.ended) setAgent(pane, { ...a, ended: true });
      } else {
        setAgent(pane, null);
      }
    }
    return;
  }
  if ([...records.values()].some((r) => r.state === "done" || r.state === "error")) {
    idleRecords(records, ["working", "blocked"]);
    for (const [id, r] of records) if (r.state === "done" || r.state === "error") records.set(id, { ...r, ended: true });
  } else agentRecords.delete(pane.id);
  syncAgent(pane);
}

/**
 * The user typed or pasted into the pane: done and error become idle; a long command's result goes away.
 * Only input counts (looking at the pane does not), so a finished agent stays visible until answered.
 */
export function markAgentSeen(pane: Pane): void {
  if (pane.unread) pane.unread = false;
  if (pane.agent?.state !== "done" && pane.agent?.state !== "error") return;
  if (pane.agent.source === "command") {
    setAgent(pane, null);
    return;
  }
  if (pane.agent.source === "signal") {
    if (pane.agent.ended || pane.exited) {
      setAgent(pane, null);
    } else {
      setAgent(pane, { app: pane.agent.app, state: "idle", since: Date.now(), source: "signal" });
    }
    return;
  }
  const records = agentRecords.get(pane.id);
  if (!records) return;
  idleRecords(records, ["done", "error"], true);
  syncAgent(pane);
}

/** Manually clears a pane's agent status (e.g. stuck working state from a background shell or crashed CLI) */
export function clearAgentStatus(pane: Pane): void {
  const records = agentRecords.get(pane.id);
  if (records) {
    // Agents repeat their last report: keep a cleared done/error as answered so the repeat does not bring it back as news
    idleRecords(records, ["done", "error"], true);
    for (const [id, r] of records) if (!r.seen) records.delete(id);
    if (!records.size) agentRecords.delete(pane.id);
  }
  if (pane.unread) pane.unread = false;
  setAgent(pane, null);
}

/** A long shell command (OSC 133) finished; panes whose program reports its own status keep that */
export function setCommandResult(pane: Pane, exitCode: number | null): void {
  if (agentRecords.has(pane.id)) return;
  if (pane.agent && (pane.agent.source === "process" || pane.agent.source === "signal")) return;
  setAgent(pane, { app: null, state: exitCode ? "error" : "done", since: Date.now(), source: "command" });
}

/** Foreground process fallback: tracks known coding agents that do not emit OSC 7501 yet */
export function setProcessAgent(pane: Pane, appId: string | null): void {
  if (agentRecords.has(pane.id)) return;
  if (!appId) {
    // An ended done/error stays until the user answers it (endAgentWork)
    if (pane.agent && !pane.agent.ended && (pane.agent.source === "process" || pane.agent.source === "signal")) {
      setAgent(pane, null);
    }
    return;
  }
  if (pane.agent?.source === "signal" && pane.agent.app === appId && !pane.agent.ended) return;
  if (pane.agent?.source === "process" && pane.agent.app === appId) return;
  // A running process may just wait for input: only signals tell that it works
  setAgent(pane, { app: appId, state: "idle", since: Date.now(), source: "process" });
}

/** Low-confidence signal fallback (OSC 9/777 notification or OSC 9;4 progress) while a known agent process runs */
export function applySignalAgent(pane: Pane, state: "working" | "blocked" | "done" | "error", msg?: string): boolean {
  if (agentRecords.has(pane.id)) return false;
  const appId = pane.agent?.app;
  if (!appId || (pane.agent?.source !== "process" && pane.agent?.source !== "signal")) return false;
  return setAgent(pane, {
    app: appId,
    state,
    ...(msg ? { msg: msg.slice(0, 120) } : {}),
    since: pane.agent?.state === state ? pane.agent.since : Date.now(),
    source: "signal",
  });
}

/** The pane's terminal is gone */
export const forgetAgent = (paneId: string): void => {
  agentRecords.delete(paneId);
  for (const fn of agentForgetHooks) fn(paneId);
};

function resetPane(p: Pane, clearCwd = false): void {
  cancelPaneCommand(p.id);
  // Clear previous agent state so restarting/switching shell/server never leaks old Working/Waiting/Done badges
  forgetAgent(p.id);
  setAgent(p, null);
  p.unread = false;
  // Recording is stopped when the old shell closes (TerminalPane)
  p.logging = false;
  p.opening = false;
  p.termId = null;
  p.progress = null;
  p.cwd = null;
  if (clearCwd) {
    p.manualLog = null; // another server or shell: not what the user chose to record
    p.localCwd = null;
    p.cwdState = null;
    p.cwdHost = null;
  }
  // localCwd stays on plain restart: the new shell opens in the last folder (falls back to home if it is gone)
  p.remoteHost = null;
  p.exited = false;
  p.exitCode = null;
  p.exitReason = null;
  p.key++;
}

/** Restarts an ended pane; reconnects first if the SSH connection dropped */
export function restartPane(tab: Tab, pane: Pane): void {
  const src = pane.source;
  if (src?.kind === "ssh") {
    if (app.connections[src.connId]?.status === "connected") return resetPane(pane);
    // If a tab is already trying to reconnect this connection, don't open a second one; wake up the tab's wait.
    const ownerTab = app.tabs.find(
      (t) => (t.kind === "ssh" || t.kind === "sftp") && t.connId === src.connId && (t.reconnect || t.connecting),
    );
    if (ownerTab) {
      reconnectNow(ownerTab);
      return;
    }
    const wake = paneReconnecting.get(src.connId);
    if (wake) return wake();
    const profile = app.profiles.find((p) => p.id === src.profileId);
    if (profile) void openInPane(tab, pane, { kind: "ssh", profile });
    else toast(tr("session.profileMissing"));
    return;
  }
  if (!src && tab.kind === "ssh" && tabStatus(tab) !== "connected") void connectTab(tab);
  else resetPane(pane);
}

// ---- Pane sources ----

/** The pane's own SSH connection (null if it uses the tab's connection) */
const paneConn = (p: Pane | undefined): string | null => (p?.source?.kind === "ssh" ? p.source.connId : null);

/** Connection the pane runs on: its own source, else the SSH tab's connection; null for local/serial panes */
export function paneConnId(tab: Tab, pane: Pane): string | null {
  if (pane.source) return paneConn(pane);
  return tab.kind === "ssh" ? tab.connId : null;
}

const inflightProfiles = new Map<string, Promise<string | null>>();

/** Uses the profile's open connection or connects (concurrent calls are deduplicated); null on cancel or error */
async function connectProfile(p: Profile): Promise<string | null> {
  touchRecent(p.id);
  const live = liveConn(p.id);
  if (live) return live;
  const pending = inflightProfiles.get(p.id);
  if (pending) return pending;
  const run = (async () => {
    try {
      const req = profileReq(p);
      const connId = await connectSsh(req, p.name, p.id);
      if (!connId || !registerSsh(connId, p.name, req)) return null;
      void startTunnels(connId);
      return connId;
    } finally {
      inflightProfiles.delete(p.id);
    }
  })();
  inflightProfiles.set(p.id, run);
  return run;
}

function setSource(pane: Pane, source: PaneSource): void {
  const old = paneConn(pane);
  const prevShell = pane.source?.kind === "local" ? pane.source.shell : null;
  const nextShell = source.kind === "local" ? source.shell : null;
  const clearCwd = source.kind !== "local" || prevShell !== nextShell;
  pane.source = source;
  resetPane(pane, clearCwd); // old shell closes, a new one opens
  const next = paneConn(pane);
  if (old && old !== next) {
    if (next && source.kind === "ssh" && app.connections[old]?.profileId === source.profileId) {
      // Reconnected to the same profile: keep the other panes and transfers sharing the old connection.
      for (const t of app.tabs)
        for (const p of t.panes)
          if (p !== pane && p.source?.kind === "ssh" && p.source.connId === old) {
            p.source.connId = next;
            resetPane(p);
          }
      rebindConn(old, next);
      void releaseConn(old, true).then(() => startTunnels(next, true));
      return;
    }
    releaseConn(old);
  }
}

const localSource = (shell: ShellInfo | null): PaneSource => {
  const s = resolveShell(shell);
  return { kind: "local", shell: s?.id ?? null, title: s?.name ?? tr("session.localTitle") };
};

/** Telnet needs no shared connection: like a local shell, each pane opens its own session */
const telnetSource = (p: Profile): PaneSource => ({ kind: "telnet", host: p.host, port: p.port, profileId: p.id, title: p.name });

/**
 * Where the pane's Telnet session connects now; null for other panes. The address and its options come from the profile
 * as it is now (kept in the tab or pane, which show it), or from neither: without the profile only the address is left.
 */
export function telnetTarget(tab: Tab, pane: Pane): { host: string; port: number; options?: Profile["telnet"] } | null {
  const at = pane.source ? (pane.source.kind === "telnet" ? pane.source : null) : tab.kind === "telnet" ? tab.telnet : null;
  if (!at) return null;
  const p = at.profileId ? app.profiles.find((x) => x.id === at.profileId && x.protocol === "telnet") : undefined;
  if (p) Object.assign(at, { host: p.host, port: p.port });
  return { host: at.host, port: at.port, options: p?.telnet };
}

const paneConnectSeq = new WeakMap<Pane, number>();
/** Ids of the panes waiting for a profile's connection: while any wait, a cancelled pane must not close the shared connection */
const profileWaiters = new Map<string, string[]>();

function setWaiters(profileId: string, panes: string[]): void {
  if (panes.length) profileWaiters.set(profileId, panes);
  else profileWaiters.delete(profileId);
}

/** A closed pane waits no longer; with the last one the connection's open question goes too */
function stopWaiting(paneId: string): void {
  for (const [profileId, panes] of profileWaiters) {
    if (!panes.includes(paneId)) continue;
    setWaiters(profileId, panes.filter((id) => id !== paneId));
    if (!profileWaiters.has(profileId)) dismissPrompts(profileId);
  }
}

/** Releases the connection if no other pane is waiting (that pane may not have bound the connection yet) */
function releaseUnclaimed(profileId: string, connId: string | null): void {
  if (connId && !profileWaiters.has(profileId)) releaseConn(connId);
}

/**
 * Opens another source in the pane: the current process closes, the selected shell/server starts.
 * If the connection is cancelled or fails, the pane stays as is; if it never opened, it opens with the tab's source.
 */
export async function openInPane(tab: Tab, pane: Pane, target: LaunchTarget): Promise<boolean> {
  const seq = (paneConnectSeq.get(pane) ?? 0) + 1;
  paneConnectSeq.set(pane, seq);
  if (target.kind !== "ssh") {
    pane.connecting = false;
    if (target.kind === "telnet") touchRecent(target.profile.id);
    setSource(pane, target.kind === "local" ? localSource(target.shell) : telnetSource(target.profile));
    return true;
  }
  const p = target.profile;
  pane.connecting = true;
  setWaiters(p.id, [...(profileWaiters.get(p.id) ?? []), pane.id]);
  let connId: string | null;
  try {
    connId = await connectProfile(p);
  } finally {
    const waiting = [...(profileWaiters.get(p.id) ?? [])];
    const at = waiting.indexOf(pane.id);
    if (at >= 0) waiting.splice(at, 1);
    setWaiters(p.id, waiting);
  }
  if (paneConnectSeq.get(pane) !== seq) {
    releaseUnclaimed(p.id, connId);
    return false;
  }
  pane.connecting = false;
  const alive = app.tabs.some((t) => t.id === tab.id && t.panes.some((x) => x.id === pane.id));
  if (!connId || !alive) {
    releaseUnclaimed(p.id, connId);
    if (alive && !pane.termId && !pane.exited) resetPane(pane);
    return false;
  }
  setSource(pane, { kind: "ssh", connId, profileId: p.id, title: p.name });
  return true;
}

/** openInPane from the pane's menu: asks like closing the pane, whose shell and connection it replaces */
export async function requestOpenInPane(tab: Tab, pane: Pane, target: LaunchTarget): Promise<void> {
  const ok = await confirmLive(livePane(pane), pendingWork(connsClosedWith([], [pane])), hasAgent(pane));
  if (ok && app.tabs.includes(tab) && tab.panes.includes(pane)) await openInPane(tab, pane, target);
}

/** Opens the selected source in a new pane (empty cell or split); the pane closes if the SSH connection fails */
export async function launchInNewPane(tab: Tab, target: LaunchTarget): Promise<void> {
  if (target.kind !== "ssh") {
    if (target.kind === "telnet") touchRecent(target.profile.id);
    splitPane(tab, undefined, { source: target.kind === "local" ? localSource(target.shell) : telnetSource(target.profile) });
    return;
  }
  const pane = splitPane(tab, undefined, { connecting: true });
  if (!pane) return;
  const ok = await openInPane(tab, pane, target);
  if (!ok && app.tabs.some((t) => t.id === tab.id && t.panes.some((x) => x.id === pane.id)) && !pane.termId)
    closePane(tab, pane.id);
}

// ---- Broadcast input ----

const allPanes = (): Pane[] => app.tabs.flatMap((t) => t.panes);
/** Hidden panes don't take part in broadcast input: commands must not reach an invisible terminal unnoticed */
const visiblePanes = (): Pane[] => app.tabs.flatMap(shownPanes);
/** Panes drawn in the tab's grid: not in a hidden cell, not behind another pane's zoom */
const shownPanes = (t: Tab): Pane[] => t.panes.slice(0, capacity(t.layout)).filter((p) => !t.zoomed || p.id === t.zoomed);

/** The saved profile the pane runs on, also when the profiles are not loaded */
const paneProfileId = (tab: Tab, pane: Pane): string | null =>
  (pane.source ? (pane.source.kind === "local" ? null : pane.source.profileId) : tabProfileId(tab)) ?? null;
const paneKey = (tab: Tab, pane: Pane): string => `${pane.source?.kind ?? "tab"}:${paneProfileId(tab, pane) ?? tabProfileId(tab) ?? ""}`;
/** Its profile is not loaded (vault locked, loading, failed): it may be production */
const colorUnknown = (tab: Tab, pane: Pane): boolean => app.profilesStatus !== "ready" && !app.profiles.length && !!paneProfileId(tab, pane);
/** Whether the pane may take part without being joined by hand */
const autoJoins = (tab: Tab, pane: Pane): boolean => !isProdPane(tab, pane) && !colorUnknown(tab, pane);

/**
 * A production pane takes part only if the user joined it by hand as that server. Checked here, not where panes change:
 * a pane becomes production by a split, another source, a move, or a new color of its session or tab.
 * While its color is unknown it also stays if it was joined as a server that was not production.
 */
function guardProduction(): void {
  if (!app.multiExec) return;
  for (const t of app.tabs)
    for (const p of t.panes) {
      const key = paneKey(t, p);
      const auto = autoJoins(t, p);
      if (p.joined && !auto && p.joinedAs !== key && (isProdPane(t, p) || p.joinedAs !== `ok:${key}`)) p.joined = false;
      const as = !p.joined ? undefined : auto && app.profilesStatus === "ready" ? `ok:${key}` : p.joinedAs;
      if (p.joinedAs !== as) p.joinedAs = as;
    }
}
$effect.root(() => {
  $effect(guardProduction);
});

export function setMultiExec(on: boolean): void {
  app.multiExec = on;
  if (on) {
    const active = activeTab();
    for (const t of app.tabs) {
      const isActive = t === active;
      const cap = capacity(t.layout);
      t.panes.forEach((p, i) => {
        p.joined = isActive && i < cap && autoJoins(t, p);
      });
    }
  }
}

/** Every non-production pane in every tab takes part in broadcast input (red/prod panes must be joined explicitly) */
export function broadcastAll(): void {
  app.multiExec = true;
  for (const t of app.tabs) {
    for (const p of t.panes) p.joined = autoJoins(t, p);
  }
}

/** Every pane leaves broadcast input; the mode stays on so panes can join again one by one */
export function broadcastNone(): void {
  for (const p of allPanes()) p.joined = false;
}

export const joinedCount = (): number => visiblePanes().filter((p) => p.joined && p.termId).length;

/** Joined panes that get input and the tabs they are in; hidden: joined panes that get nothing while hidden */
export function broadcastScope(): { panes: number; tabs: number; hidden: number } {
  const visible = new Set(visiblePanes());
  const scope = { panes: 0, tabs: 0, hidden: 0 };
  for (const t of app.tabs) {
    const live = t.panes.filter((p) => p.joined && p.termId);
    const shown = live.filter((p) => visible.has(p)).length;
    scope.panes += shown;
    scope.hidden += live.length - shown;
    if (shown) scope.tabs++;
  }
  return scope;
}

/** What a line ends with in the pane: a serial tab's own choice, whether typed, pasted or sent from another pane */
const lineEndOf = (pane: Pane): string =>
  SERIAL_LINE_ENDS[app.tabs.find((t) => t.kind === "serial" && t.panes.includes(pane))?.serial?.view?.lineEnd ?? "CR"];

export const serialView = (tab: Tab): SerialView => ({ ...SERIAL_VIEW_DEFAULTS, ...tab.serial?.view });

/** Changes the serial tab's view; the tab's profile keeps it for next time */
export async function setSerialView(tab: Tab, patch: Partial<SerialView>): Promise<void> {
  if (!tab.serial) return;
  const view = { ...serialView(tab), ...patch };
  tab.serial.view = view;
  const profile = app.profiles.find((p) => p.id === tab.serial?.profileId);
  if (!profile) return;
  try {
    await api.profileSave(profileInput({ ...profile, serial: { baud: 115200, ...SERIAL_DEFAULTS, ...profile.serial, view } }));
    await loadProfiles();
  } catch (e) {
    toast(errorText(e), "error");
  }
}

/** Input encoded for the pane typed into, as another pane's program expects it: paste markers and cursor keys */
export function inputFor(modes: InputModes, data: string, paste: boolean): string {
  if (paste) {
    const text = data.replace(/^\x1b\[200~|\x1b\[201~$/g, "");
    return modes.bracketedPaste ? `\x1b[200~${text}\x1b[201~` : text;
  }
  const key = /^\x1b[[O]([A-DFH])$/.exec(data);
  return key ? `\x1b${modes.appCursor ? "O" : "["}${key[1]}` : data;
}

/** Between two broadcast lines null; while one is typed, the shell each pane had when it began */
let broadcastLine: Map<string, string | null> | null = null;

/**
 * The joined panes that have the whole line so far: one that reconnected in the middle of it waits for the next line.
 * The pane typed into always has it: with a new shell there (after Ctrl+D, or `q` in less, no line had ended) a new line begins.
 */
function wholeLine(pane: Pane, members: Pane[], data: string, seen: boolean): Pane[] {
  const shell = (p: Pane) => (p.connecting ? null : p.termId);
  if (broadcastLine?.has(pane.id) && broadcastLine.get(pane.id) !== shell(pane)) broadcastLine = null;
  // A terminal reply or mouse report does not begin a line
  if (!seen && !broadcastLine) return members;
  const line = (broadcastLine ??= new Map());
  for (const p of members) if (!line.has(p.id)) line.set(p.id, shell(p));
  if (/[\r\x03]$/.test(data)) broadcastLine = null;
  return members.filter((p) => line.get(p.id) === shell(p));
}

/** seen: the data is the user's input, which answers a finished agent in every pane it reaches */
function writeAll(targets: Pane[], data: string, seen = false, encode?: (pane: Pane) => string): void {
  for (const p of targets) {
    if (!p.termId || p.connecting) continue;
    if (seen) markAgentSeen(p);
    // A write error usually means the terminal just closed; the term-exit event updates the UI
    api.termWrite(p.termId, (encode?.(p) ?? data).replaceAll("\r", lineEndOf(p))).catch(() => {});
  }
}

export function draftTargets() {
  const visible = new Set(visiblePanes());
  return app.tabs.flatMap((tab) => {
    const pane = focusedPane(tab);
    if (!pane?.termId || pane.connecting || pane.exited || !visible.has(pane)) return [];
    const source = pane.source;
    const profile = source
      ? source.kind === "local" ? null : app.profiles.find((p) => p.id === source.profileId)
      : tabProfile(tab);
    return [{
      pane, id: pane.termId, title: pane.source?.title ?? tab.title,
      tags: profile?.tags ?? [], prod: isProdPane(tab, pane),
    }];
  });
}

export function sendDraft(ids: string[], command: string, execute: boolean): boolean {
  if (!command.trim() || CONTROL_CHARS.test(command)) return false;
  const targets = draftTargets().filter((target) => ids.includes(target.id));
  if (!targets.length || targets.length !== ids.length) return false;
  writeAll(targets.map((target) => target.pane), command + (execute ? "\r" : ""), true);
  return true;
}

/**
 * seen: typed or pasted by the user (not a terminal reply or mouse report): ends done/error in every pane it reaches
 * paste: the data is pasted text, with the paste markers of this pane's mode
 */
export function sendInput(pane: Pane, data: string, broadcast = true, seen = false, paste = false): void {
  if (broadcast) guardProduction(); // the effect may not have run yet
  const members = broadcast && app.multiExec && pane.joined ? visiblePanes().filter((p) => p.joined) : [];
  // The pane typed into counts even if its shell has ended
  if (seen) markAgentSeen(pane);
  if (!app.multiExec) broadcastLine = null;
  if (!members.includes(pane)) return writeAll([pane], data, seen);
  writeAll(wholeLine(pane, members, data, seen), data, seen, (p) => {
    const modes = p === pane ? undefined : paneActions.get(p.id)?.modes?.();
    return modes ? inputFor(modes, data, paste) : data;
  });
}

/** Sends a saved snippet to the active terminal (to all joined panes if broadcast input is on, unless broadcast: false) */
export async function runSnippet(
  command: string,
  execute: boolean,
  name = "",
  { broadcast = true }: { broadcast?: boolean } = {},
): Promise<void> {
  const tab = activeTab();
  const pane = tab && focusedPane(tab);
  if (!tab || !pane?.termId) return toast(tr("session.openTerminalFirst"));
  const { termId, exited } = pane;
  // For a command with {{variables}} the values are asked first
  const vars = snippetVars(command);
  if (vars.length) {
    const values = await ask<Record<string, string>>({ type: "vars", name, vars });
    if (!values) return;
    command = fillSnippet(command, values);
  }
  // The question a paste of the same text gets on a production pane; a broadcast was confirmed by the caller
  const lines = /[\r\n]/.test(command);
  const risky = RISKY_COMMAND.test(command) || (lines && settings.confirmMultilinePaste);
  if (risky && (execute || lines) && isProdPane(tab, pane) && !(broadcast && app.multiExec && pane.joined)) {
    const title = name || tr("snippets.broadcastRun");
    if (!(await ask<boolean>({ type: "confirm", title, body: tr("terminal.riskyProdBody"), action: tr("snippets.broadcastRun") }))) return;
  }
  // Another tab may be in front by now, or the terminal gone: the command goes where it was started or nowhere
  if (!app.tabs.includes(tab) || !tab.panes.includes(pane) || pane.termId !== termId || pane.exited !== exited)
    return toast(tr("snippets.targetGone"), "error");
  // A command run from a focused pane removed from the group must not go to the other servers
  sendInput(pane, command.replace(/\r?\n/g, "\r") + (execute ? "\r" : ""), broadcast, true);
  // Only the name: the command may hold the values typed for its {{variables}}
  record("snippet.run", name);
}

// ---- Profile extras: color, startup command, saved tunnels ----

export const COLOR_CLASS: Record<ProfileColor, string> = {
  red: "bg-red-500",
  amber: "bg-amber-500",
  green: "bg-green-500",
  blue: "bg-blue-500",
  purple: "bg-purple-500",
};

type ReqField = "req" | "ftpReq" | "s3Req" | "webdavReq" | "vncReq" | "rdpReq";
/** The tab's connection request, whichever protocol it is (a tab has at most one) */
const tabReq = (tab: Pick<Tab, ReqField>) => tab.req ?? tab.ftpReq ?? tab.s3Req ?? tab.webdavReq ?? tab.vncReq ?? tab.rdpReq ?? null;

const tabProfileId = (tab: Pick<Tab, ReqField | "telnet" | "serial">) => (tabReq(tab) ?? tab.telnet ?? tab.serial)?.profileId;
export const tabProfile = (tab: Pick<Tab, ReqField | "telnet" | "serial">): Profile | undefined => {
  const pid = tabProfileId(tab);
  return pid ? app.profiles.find((p) => p.id === pid) : undefined;
};

/** Connections where the startup command ran: opening a pane must not rerun the command (e.g. tmux attach) */
const startupDone = new Set<string>();

/** Runs the profile's startup command once in the first SSH shell opened on the connection (again after reconnect) */
export function runStartupCommand(tab: Tab, termId: string): void {
  const cmd = tabProfile(tab)?.startupCommand?.trim();
  if (!cmd || !tab.connId || startupDone.has(tab.connId)) return;
  startupDone.add(tab.connId);
  api.termWrite(termId, cmd.replace(/\r?\n/g, "\r") + "\r").catch(() => {});
}

/** One at a time: two connections of a profile opening together must not start the same tunnel twice */
let tunnelTurn: Promise<void> = Promise.resolve();
/** After a reconnect the server may hold a -R port for the old session until it notices that one is gone */
const REMOTE_RETRY_SEC = [5, 15, 30, 60];

/**
 * Opens the connection's tunnels: the ones saved in its profile, and after a reconnect also those it had before (the
 * backend stops them all when a connection closes). A tunnel already open on another connection of the profile is left alone.
 */
function startTunnels(connId: string, reconnected = false): Promise<void> {
  tunnelTurn = tunnelTurn.then(() => openTunnels(connId, reconnected)).catch((e) => console.error("Tunnels:", e));
  return tunnelTurn;
}

async function openTunnels(connId: string, reconnected: boolean): Promise<void> {
  const live = () => app.connections[connId]?.status === "connected";
  if (!live()) return;
  const profileId = app.connections[connId].profileId;
  const wanted = wantedForwards(connId, app.profiles.find((p) => p.id === profileId)?.tunnels ?? []);
  if (!wanted.length) return;
  const running = (await api.forwardList().catch(() => [])).filter((f) => {
    const c = app.connections[f.connId];
    return f.connId === connId || (!!profileId && c?.profileId === profileId && c.status === "connected");
  });
  const specs = wanted.filter((spec) => !running.some((f) => sameForward(f.spec, spec)));
  const failures: { port: number; reason: unknown }[] = [];
  await Promise.all(
    specs.map(async (spec) => {
      try {
        await startForward(connId, spec);
      } catch (reason) {
        if (reconnected && spec.kind === "remote") void retryRemoteTunnel(connId, spec, reason);
        else failures.push({ port: spec.bindPort, reason });
      }
    }),
  );
  if (live()) tunnelsFailed(failures);
}

async function retryRemoteTunnel(connId: string, spec: ForwardSpec, reason: unknown): Promise<void> {
  for (const sec of REMOTE_RETRY_SEC) {
    await new Promise((done) => setTimeout(done, sec * 1000));
    if (app.connections[connId]?.status !== "connected" || !wantedForwards(connId, [spec]).length) return;
    try {
      return await startForward(connId, spec);
    } catch (e) {
      reason = e;
    }
  }
  tunnelsFailed([{ port: spec.bindPort, reason }]);
}

/** One toast for all the tunnels that failed on this connect, with the first error */
function tunnelsFailed(failures: { port: number; reason: unknown }[]): void {
  if (!failures.length) return;
  const ports = failures.map((f) => f.port);
  const error = errorText(failures[0].reason);
  toast(
    ports.length === 1 ? tr("session.tunnelFailed", { port: ports[0], error }) : tr("session.tunnelsFailed", { ports: ports.join(", "), error }),
    "error",
  );
}

// ---- Connections ----

/** Tab kinds that own their backend connection (one per tab, never shared with panes) and how it is closed */
const OWN_CONN_DISCONNECT = {
  ftp: (connId: string) => api.ftpDisconnect(connId),
  s3: (connId: string) => api.s3Disconnect(connId),
  webdav: (connId: string) => api.webdavDisconnect(connId),
  vnc: (connId: string) => api.vncDisconnect(connId),
  rdp: (connId: string) => api.rdpDisconnect(connId),
} satisfies Partial<Record<TabKind, (connId: string) => Promise<void>>>;
type OwnConnKind = keyof typeof OWN_CONN_DISCONNECT;
/** hasOwn, not `in`: restored session kinds are untrusted ("constructor" must not match) */
const ownsConn = (kind: string): kind is OwnConnKind => Object.hasOwn(OWN_CONN_DISCONNECT, kind);

export const liveConnections = (): { connId: string; label: string }[] =>
  Object.entries(app.connections)
    .filter(([connId, c]) => c.status === "connected" && !app.tabs.some((t) => ownsConn(t.kind) && t.connId === connId))
    .map(([connId, c]) => ({ connId, label: c.label }));

export interface LiveSession {
  /** Unique row id (connId for SSH/FTP, tabId for Serial/Telnet) */
  id: string;
  protocol: Protocol;
  label: string;
  /** Backend connection id for SSH and FTP/FTPS/FTPES */
  connId?: string;
  /** Tab id for tab-backed sessions (FTP, Serial, Telnet) */
  tabId?: string;
}

/** Unified live sessions across SSH, FTP/FTPS/FTPES, S3, WebDAV/WebDAVS, Serial, and Telnet */
export function liveSessions(): LiveSession[] {
  const out: LiveSession[] = liveConnections().map(({ connId, label }) => ({ id: connId, protocol: "ssh", label, connId }));
  for (const tab of app.tabs) {
    if (ownsConn(tab.kind)) {
      const conn = tab.connId ? app.connections[tab.connId] : undefined;
      if (tab.connId && conn?.status === "connected") {
        const protocol: Protocol =
          tab.kind === "ftp" ? (tab.ftpReq?.protocol ?? "ftp") : tab.kind === "webdav" ? (tab.webdavReq?.tls ? "webdavs" : "webdav") : tab.kind;
        out.push({ id: tab.connId, protocol, label: conn.label || tab.title, connId: tab.connId, tabId: tab.id });
      }
    } else if (tab.kind === "serial" && tabStatus(tab) === "connected") {
      out.push({
        id: tab.id,
        protocol: "serial",
        label: tab.serial ? `${tab.serial.port} @ ${tab.serial.baud}` : tab.title,
        tabId: tab.id,
      });
    } else if (tab.kind === "telnet" && tabStatus(tab) === "connected") {
      out.push({
        id: tab.id,
        protocol: "telnet",
        label: tab.telnet ? `${tab.telnet.host}:${tab.telnet.port}` : tab.title,
        tabId: tab.id,
      });
    }
  }
  return out;
}

/** Disconnects or closes a live session from the Open Connections drawer */
export function disconnectSession(session: LiveSession): void {
  if (session.protocol === "ssh" && session.connId) {
    // ssh-closed with no reason follows: tabs show disconnected and no auto-reconnect starts
    const connId = session.connId;
    removePastedImages(connId, () => api.sshDisconnect(connId).catch((e) => toast(errorText(e), "error")));
    return;
  }
  const p = session.protocol;
  const kind = p === "ftps" || p === "ftpes" ? "ftp" : p === "webdavs" ? "webdav" : p;
  if (ownsConn(kind) && session.connId) {
    const conn = app.connections[session.connId];
    if (conn) conn.status = "closed";
    if (isFileProtocol(p)) pauseConnTransfers(session.connId);
    OWN_CONN_DISCONNECT[kind](session.connId).catch((e) => toast(errorText(e), "error"));
    return;
  }
  if (session.tabId) closeTab(session.tabId);
}

/** Where a saved session is open: its own tabs, and its panes in other tabs */
export const profileSessions = (id: string): { tab: Tab; pane?: Pane }[] =>
  app.tabs.flatMap((tab): { tab: Tab; pane?: Pane }[] =>
    tabProfileId(tab) === id ? [{ tab }] : tab.panes.filter((p) => paneProfileId(tab, p) === id).map((pane) => ({ tab, pane })),
  );

/** Disconnects a saved session everywhere; terminals of other servers in the same tab stay open */
export async function disconnectProfile(id: string): Promise<void> {
  const open = profileSessions(id);
  const own = (tab: Tab) => tab.panes.filter((p) => paneProfileId(tab, p) === id);
  const mixed = open.filter((s) => !s.pane && own(s.tab).length < s.tab.panes.length).map((s) => s.tab);
  const tabs = open.filter((s) => !s.pane && !mixed.includes(s.tab)).map((s) => s.tab);
  const panes = [...open.filter((s) => s.pane), ...mixed.flatMap((tab) => own(tab).map((pane) => ({ tab, pane })))] as { tab: Tab; pane: Pane }[];
  const list = panes.map((s) => s.pane);
  const conns = connsClosedWith(tabs, list);
  for (const tab of mixed) if (tab.connId) conns.add(tab.connId);
  const live = hasLiveTabs(tabs) || mixed.some((tab) => tabStatus(tab) === "connected") || list.some(livePane);
  if (!(await confirmLive(live, pendingWork(conns), hasAgentTabs(tabs) || list.some(hasAgent)))) return;
  for (const tab of tabs) closeTab(tab.id);
  for (const { tab, pane } of panes) if (tab.panes.includes(pane)) closePane(tab, pane.id);
  for (const tab of mixed) {
    const connId = tab.connId;
    if (!connId || !app.tabs.includes(tab)) continue;
    tab.connId = null;
    trackConnClose(releaseConn(connId));
  }
}

/** A connection closed for good: its transfers and kept editor text go with it (resolves after part cleanup) */
function dropConn(connId: string): Promise<void> {
  for (let i = strandedEditors.length - 1; i >= 0; i--) if (strandedEditors[i].connId === connId) strandedEditors.splice(i, 1);
  return dropConnTransfers(connId);
}

/** A reconnect replaced the connection: transfers, kept editor text and pasted images move to the new one */
function rebindConn(oldConnId: string, newConnId: string): void {
  rebindConnTransfers(oldConnId, newConnId);
  rebindForwards(oldConnId, newConnId);
  for (const s of strandedEditors) if (s.connId === oldConnId) s.connId = newConnId;
  const images = pastedImages.get(oldConnId);
  pastedImages.delete(oldConnId);
  for (const path of images ?? []) trackPastedImage(newConnId, path);
}

/** Clipboard images uploaded to each SSH connection's /tmp (image paste); an agent may read them any time until it closes */
const pastedImages = new Map<string, string[]>();
export function trackPastedImage(connId: string, path: string): void {
  pastedImages.set(connId, [...(pastedImages.get(connId) ?? []), path]);
}
/** A server that doesn't answer must not hold the disconnect back for long */
const PASTED_CLEANUP_MS = 5_000;
/** Deletes the connection's pasted images, then runs next (at once when there are none) */
function removePastedImages(connId: string, next: () => void): void {
  const paths = pastedImages.get(connId);
  pastedImages.delete(connId);
  if (!paths) return next();
  // Best effort: the server may refuse or the connection may already be gone
  const removed = Promise.all(paths.map((p) => api.sftpRemove(connId, p, false).catch(() => {})));
  void Promise.race([removed, new Promise((r) => setTimeout(r, PASTED_CLEANUP_MS))]).then(next);
}

/** Connection cleanups started by closing tabs; a tab window waits for them before its webview goes */
const connCloses = new Set<Promise<void>>();
function trackConnClose(p: Promise<unknown>): void {
  const done: Promise<void> = p.then(
    () => {},
    () => {},
  ).then(() => {
    connCloses.delete(done);
  });
  connCloses.add(done);
}
/** Resolves once all connection closes (transfer discard, pasted images, disconnect) of closed tabs finished */
export async function flushConnCloses(): Promise<void> {
  while (connCloses.size) await Promise.all([...connCloses]);
}

/** Closes the connection if no tab or pane uses it anymore; resolves once it is closed (at once if it stays or already was) */
/** replaced: a new connection took its place, and the caller opens the tunnels on that one */
async function releaseConn(connId: string, replaced = false): Promise<void> {
  if (app.tabs.some((t) => t.connId === connId || t.panes.some((p) => paneConn(p) === connId))) return;
  const c = app.connections[connId];
  delete app.connections[connId];
  startupDone.delete(connId);
  dropForwards(connId);
  const dropped = dropConn(connId);
  if (c?.status === "connected") record("conn.close", c.label);
  if (c?.status === "closed") {
    pastedImages.delete(connId);
    await dropped;
  } else {
    await dropped;
    await new Promise<void>((done) => removePastedImages(connId, done));
    await api.sshDisconnect(connId).catch((e) => toast(errorText(e), "error"));
  }
  if (!replaced) handOverTunnels(c?.profileId);
}

/** The connection that had the profile's tunnels is gone: another open one of the same profile takes them over */
function handOverTunnels(profileId: string | null | undefined): void {
  const other = profileId && liveConn(profileId);
  if (other) void startTunnels(other, true);
}

/**
 * "reconnect": the session ended; "force": still connected, a new connection replaces it (S3 and WebDAV never notice a
 * dead one, and read renewed keys only when connecting); null: nothing to do
 */
export function reconnectState(tab: Tab): "reconnect" | "force" | null {
  const st = tabStatus(tab);
  if (tab.kind === "ssh" && tab.req) return st === "connected" ? "force" : st === "closed" ? "reconnect" : null;
  if ((tab.kind === "s3" || tab.kind === "webdav") && st === "connected") return "force";
  if ((tab.kind === "sftp" || ownsConn(tab.kind)) && tabReq(tab)) return st === "closed" ? "reconnect" : null;
  if (tab.kind === "local" || tab.kind === "telnet" || tab.kind === "serial")
    return tab.panes.some((p) => p.exited) ? "reconnect" : null;
  return null;
}

/** Reconnect from a menu: replacing a live connection ends every shell on it, in other tabs too, so it asks like closing them */
export async function requestReconnect(tab: Tab): Promise<void> {
  const { connId } = tab;
  if (connId && reconnectState(tab) === "force") {
    const panes = app.tabs.flatMap((t) => t.panes.filter((p) => paneConnId(t, p) === connId));
    if (!(await confirmLive(panes.some(livePane), 0, panes.some(hasAgent)))) return;
    // Closed or reconnected by itself while the question was open
    if (!app.tabs.includes(tab) || tab.connId !== connId) return;
  }
  reconnectTab(tab);
}

/** Reconnects SSH/SFTP/FTP tabs; terminal tabs (local, telnet, serial) restart their ended panes */
export function reconnectTab(tab: Tab): void {
  if (tab.kind === "ftp") void connectFtpTab(tab);
  else if (tab.kind === "s3") void connectS3Tab(tab);
  else if (tab.kind === "webdav") void connectWebDavTab(tab);
  else if (tab.kind === "vnc") void connectVncTab(tab);
  else if (tab.kind === "rdp") void connectRdpTab(tab);
  else if (tab.kind === "ssh" || tab.kind === "sftp") void connectTab(tab);
  else for (const p of tab.panes) if (p.exited) restartPane(tab, p);
}

/**
 * A restored tab whose server cannot be reached stays open to retry: closing it would also drop it from the saved
 * session. Cancelling its prompt still closes it.
 */
function keepsFailed(tab: Tab): boolean {
  // The lock took the question away, the user did not cancel it. An interrupted session restore opens its tab again itself.
  if (vaultClosed() && tab.restored !== "connecting") {
    tab.lastError ??= tr("session.lockedWhileConnecting");
    return true;
  }
  if (tab.restored === "connecting" && tab.lastError) tab.restored = "kept";
  return tab.restored === "kept";
}

/** Sets up the tab's connection (first connection or reconnect) */
export async function connectTab(tab: Tab): Promise<void> {
  if (!tab.req || tab.connecting) return;
  const peers = tab.connId ? app.tabs.filter((peer) => peer.connId === tab.connId) : [tab];
  if (peers.some((peer) => peer.connecting)) return;
  for (const peer of peers) if (peer.reconnect) cancelReconnect(peer);
  tab.connecting = true;
  tab.lastError = null;
  const req = currentReq(tab.req, (p) => p === "ssh");
  const connId = await connectSsh(req, tab.title, tab.id);
  tab.connecting = false;
  if (!app.tabs.some((t) => t.id === tab.id)) {
    // The tab was closed while connecting
    if (connId) api.sshDisconnect(connId).catch(() => {});
    return;
  }
  if (!connId || !attachConn(tab, connId, req)) {
    const kept = keepsFailed(tab);
    // Don't leave a tab that never connected, unless panes with their own server are open in it
    if (!tab.connId && !kept && !tab.panes.some((p) => p.source || p.connecting)) closeUnconnected(tab);
  } else {
    record("conn.open", tab.title, { target: paneTarget(tab) });
  }
}

export function handleFtpClosed({ connId, reason }: FtpClosedEvent): void {
  if (!app.tabs.some((tab) => tab.kind === "ftp" && tab.connId === connId)) return;
  const connection = app.connections[connId];
  if (connection?.status !== "connected") return;
  connection.status = "closed";
  for (const tab of app.tabs) if (tab.connId === connId) tab.lastError = errorText(reason);
  // Like SSH: the queue is kept (paused) and moves to the new connection on reconnect instead of failing item by item.
  pauseConnTransfers(connId);
  const message = tr("session.labeledError", { label: connection.label, error: errorText(reason) });
  record("conn.lost", connection.label, { target: errorText(reason) });
  reportLost(connection.label, message);
  for (const tab of app.tabs) {
    if (tab.connId !== connId) continue;
    noteTabError(tab.id, message);
    if (settings.autoReconnect && !tab.connecting && !tab.reconnect) void autoReconnect(tab, () => reconnectFtpQuiet(tab));
  }
}

/** An automatic FTP attempt: without dialogs, so a question (password, new certificate) ends the loop */
async function reconnectFtpQuiet(tab: Tab): Promise<QuietResult> {
  if (!tab.ftpReq) return "user";
  const req = currentReq(tab.ftpReq, isFtpProtocol);
  let connId: string;
  try {
    connId = await api.ftpConnect({ ...req, secret: null, saveSecret: false });
  } catch (e) {
    const raw = typeof e === "string" ? e : String(e);
    return raw.includes("err.ftp.auth") || raw.includes("err.ftp.tlsRequired") || tlsCertInfo(raw) ? "user" : "retry";
  }
  return {
    adopt: () => {
      adoptOwnConn(tab, "ftp", connId, req, () => { tab.ftpReq = { ...req, secret: null, saveSecret: false }; });
      return true;
    },
    drop: () => void api.ftpDisconnect(connId).catch(() => {}),
  };
}

/** Error toasts of own-connection tabs (FTP drop, failed (re)connects): a connect that works takes them back */
const tabErrorToasts = new Map<string, Set<string>>();
function noteTabError(tabId: string, message: string): void {
  tabErrorToasts.set(tabId, (tabErrorToasts.get(tabId) ?? new Set()).add(message));
}

/** The target password dialog of an own-connection tab (FTP, S3, WebDAV, VNC, RDP); saving needs a profile */
const askTargetSecret = (tab: Tab, profileId: string | null, error: string | null, save: boolean) =>
  ask<SecretAnswer>({ type: "secret", kind: "password", hop: "target", target: tab.title, error, canSave: !!profileId, save }, tab.id);

/**
 * After an own-connection connect attempt: a tab closed meanwhile drops the new connection and a tab that never
 * connected closes; otherwise setup() stores the tab's secret-free request, the tab takes connId and the old one goes.
 */
function adoptOwnConn(tab: Tab, kind: OwnConnKind, connId: string | null, req: NonNullable<ReturnType<typeof tabReq>>, setup: () => void): void {
  if (!app.tabs.some((t) => t.id === tab.id)) {
    if (connId) OWN_CONN_DISCONNECT[kind](connId).catch(() => {});
    return;
  }
  if (!connId) {
    // vncMeta: a desktop tab that was connected and then disconnected by the user or the idle timeout
    // A remote desktop that failed stays with its error (wake the host, edit the profile, retry); a cancelled one closes
    const kept = keepsFailed(tab);
    const keepError = (kind === "vnc" || kind === "rdp") && tab.lastError;
    if (!tab.connId && !tab.vncMeta && !keepError && !kept) closeUnconnected(tab);
    return;
  }
  const old = tab.connId;
  tab.lastError = null;
  for (const message of tabErrorToasts.get(tab.id) ?? []) dropLostToast(message);
  tabErrorToasts.delete(tab.id);
  setup();
  tab.connId = connId;
  app.connections[connId] = { label: tab.title, profileId: req.profileId ?? null, status: "connected", address: connAddress(req) };
  record("conn.open", tab.title, { target: paneTarget(tab) });
  if (old && old !== connId) {
    delete app.connections[old];
    // Remote desktops have no transfers or editors to move to the new connection
    if (kind !== "vnc" && kind !== "rdp") rebindConn(old, connId);
    OWN_CONN_DISCONNECT[kind](old).catch(() => {});
  }
}

/**
 * Asks about a server certificate that could not be verified: true once it is pinned (connect again), false if refused,
 * null when the error is about something else. Only this exact certificate is pinned for host:port; any other one asks
 * again (like an SSH host key).
 */
async function offerCertTrust(tab: Tab, raw: string): Promise<boolean | null> {
  const cert = tlsCertInfo(raw);
  if (!cert) return null;
  if (!(await ask<boolean>({ type: "tlsCert", info: cert }, tab.id))) return false;
  await api.ftpTrustCert(cert.host, cert.port, cert.fingerprint);
  return true;
}

/** Sets up the FTP / FTPS / FTPES connection (first connection or reconnect) */
export async function connectFtpTab(tab: Tab): Promise<void> {
  if (!tab.ftpReq || tab.connecting) return;
  if (tab.reconnect) cancelReconnect(tab);
  tab.connecting = true;
  tab.lastError = null;
  const base = currentReq(tab.ftpReq, isFtpProtocol);
  let secret: string | null = base.secret ?? null;
  let saveSecret = base.saveSecret;
  let askedSecret = false;
  let connId: string | null = null;
  try {
    for (;;) {
      try {
        connId = await api.ftpConnect({ ...base, secret, saveSecret });
        if (saveSecret) void loadProfiles();
        break;
      } catch (caught) {
        let e = caught;
        const raw = typeof e === "string" ? e : String(e);
        try {
          const trusted = await offerCertTrust(tab, raw);
          if (trusted) continue;
          if (trusted === false) {
            connId = null;
            break;
          }
        } catch (err) {
          e = err;
        }
        if (raw.includes("err.ftp.auth")) {
          const profile = base.profileId ? app.profiles.find((p) => p.id === base.profileId) : undefined;
          const showErr = askedSecret || !!profile?.hasSecret;
          const a = await askTargetSecret(tab, base.profileId, showErr ? errorText(e) : null, saveSecret);
          if (!a) {
            connId = null;
            break;
          }
          askedSecret = true;
          secret = a.secret;
          saveSecret = a.save;
          continue;
        }
        tab.lastError = errorText(e);
        const message = tr("session.labeledError", { label: tab.title, error: tab.lastError });
        toast(message, "error");
        noteTabError(tab.id, message);
        connId = null;
        break;
      }
    }
  } finally {
    secret = null;
    tab.connecting = false;
  }
  adoptOwnConn(tab, "ftp", connId, base, () => { tab.ftpReq = { ...base, secret: null, saveSecret: false }; });
}

/** Sets up an S3 / S3-compatible connection (first connection or reconnect) */
export async function connectS3Tab(tab: Tab): Promise<void> {
  if (!tab.s3Req || tab.connecting) return;
  tab.connecting = true;
  tab.lastError = null;
  const base = currentReq(tab.s3Req, (p) => p === "s3");
  let secret: string | null = base.secret ?? null;
  let saveSecret = base.saveSecret;
  let connId: string | null = null;
  let confirmed = !base.credentialsProfile;
  try {
    for (;;) {
      try {
        confirmed ||= await askDialog(tr("profile.awsConfirm", { name: base.credentialsProfile ?? "", endpoint: base.endpoint }), { kind: "warning" });
        if (!confirmed) break;
        const res = await api.s3Connect({ ...base, secret, saveSecret });
        // The keys come from the AWS profile: there is no secret to ask for, only the server's reason to show
        if (base.credentialsProfile && res.status !== "connected") throw res.status === "authFailed" ? res.message : "err.s3.credentials";
        if (res.status === "connected") {
          connId = res.connId;
          if (saveSecret) void loadProfiles();
          break;
        }
        const a = await askTargetSecret(tab, base.profileId, res.status === "authFailed" ? errorText(res.message) : null, saveSecret);
        if (!a) {
          connId = null;
          break;
        }
        secret = a.secret;
        saveSecret = a.save;
      } catch (caught) {
        let e = caught;
        try {
          const trusted = await offerCertTrust(tab, String(caught));
          if (trusted) continue;
          if (trusted === false) {
            connId = null;
            break;
          }
        } catch (err) {
          e = err;
        }
        tab.lastError = errorText(e);
        const message = tr("session.labeledError", { label: tab.title, error: tab.lastError });
        toast(message, "error");
        noteTabError(tab.id, message);
        connId = null;
        break;
      }
    }
  } finally {
    secret = null;
    tab.connecting = false;
  }
  adoptOwnConn(tab, "s3", connId, base, () => { tab.s3Req = { ...base, secret: null, saveSecret: false }; });
}

/** Sets up a WebDAV / WebDAVS connection (first connection or reconnect) */
export async function connectWebDavTab(tab: Tab): Promise<void> {
  if (!tab.webdavReq || tab.connecting) return;
  tab.connecting = true;
  tab.lastError = null;
  const base = currentReq(tab.webdavReq, isWebDavProtocol);
  let secret: string | null = base.secret ?? null;
  let saveSecret = base.saveSecret;
  let connId: string | null = null;
  try {
    for (;;) {
      try {
        const res = await api.webdavConnect({ ...base, secret, saveSecret });
        if (res.status === "connected") {
          connId = res.connId;
          if (saveSecret) void loadProfiles();
          break;
        }
        const a = await askTargetSecret(tab, base.profileId, res.status === "authFailed" ? errorText(res.message) : null, saveSecret);
        if (!a) {
          connId = null;
          break;
        }
        secret = a.secret;
        saveSecret = a.save;
      } catch (caught) {
        let e = caught;
        try {
          const trusted = await offerCertTrust(tab, String(caught));
          if (trusted) continue;
          if (trusted === false) {
            connId = null;
            break;
          }
        } catch (err) {
          e = err;
        }
        tab.lastError = errorText(e);
        const message = tr("session.labeledError", { label: tab.title, error: tab.lastError });
        toast(message, "error");
        noteTabError(tab.id, message);
        connId = null;
        break;
      }
    }
  } finally {
    secret = null;
    tab.connecting = false;
  }
  adoptOwnConn(tab, "webdav", connId, base, () => { tab.webdavReq = { ...base, secret: null, saveSecret: false }; });
}

// ---- VNC / RDP Remote Desktop ----
export interface RdpCapabilities {
  displayControl: boolean;
  clipboard: boolean;
}
const rdpCapsCache = new Map<string, RdpCapabilities>();
let rdpCapsListening: Promise<unknown> | null = null;

export function setRdpCapabilities(connId: string, caps: RdpCapabilities): void {
  rdpCapsCache.set(connId, caps);
}

export function getRdpCapabilities(connId: string): RdpCapabilities | undefined {
  return rdpCapsCache.get(connId);
}

function ensureRdpCapsListener(): Promise<unknown> {
  rdpCapsListening ??= onRdpCapabilities((e) => {
    setRdpCapabilities(e.connId, { displayControl: e.displayControl, clipboard: e.clipboard });
  }).catch(() => {
    rdpCapsListening = null;
  });
  return rdpCapsListening;
}

/** `drawn` (VNC): call it once the frame is on the canvas or dropped; the server is held back until then */
type VncFrameHandler = (data: Uint8Array, drawn?: () => void) => void;
const vncFrameSinks = new Map<string, { token?: symbol; sink: VncFrameHandler | null; queue: Uint8Array[]; bytes: number; refresh: boolean }>();

function desktopChannel(tabId: string): VncFrameHandler {
  const token = Symbol();
  vncFrameSinks.set(tabId, { token, sink: vncFrameSinks.get(tabId)?.sink ?? null, queue: [], bytes: 0, refresh: false });
  return (data, drawn) => {
    // Late packets of the old connection must not reach the new canvas.
    const entry = vncFrameSinks.get(tabId);
    if (entry?.token !== token) return;
    if (entry.sink) return entry.sink(data, drawn);
    drawn?.();
    if (!entry.refresh && entry.queue.length < 256 && entry.bytes + data.byteLength <= 64 * 1024 * 1024) {
      entry.bytes += data.byteLength;
      entry.queue.push(data);
    } else {
      entry.refresh = true;
      entry.queue.length = 0;
    }
  };
}

/** Subscribes DesktopTab to binary framebuffer frames for this tab and replays any early buffered frames */
export function attachDesktopFrameSink(tabId: string, sink: VncFrameHandler): () => void {
  let entry = vncFrameSinks.get(tabId);
  if (!entry) {
    entry = { sink, queue: [], bytes: 0, refresh: false };
    vncFrameSinks.set(tabId, entry);
  } else {
    entry.sink = sink;
    for (const frame of entry.queue.splice(0)) sink(frame);
    entry.bytes = 0;
    if (entry.refresh) {
      entry.refresh = false;
      const tab = app.tabs.find((item) => item.id === tabId);
      if (tab?.connId) {
        const refresh = tab.kind === "rdp" ? api.rdpRepaint(tab.connId) : api.vncRequestRefresh(tab.connId, true);
        void refresh.catch((e) => toast(errorText(e), "error"));
      }
    }
  }
  return () => {
    const cur = vncFrameSinks.get(tabId);
    if (cur && cur.sink === sink) {
      cur.sink = null;
      if (app.vault === "locked") cur.refresh = true;
    }
  };
}

/** Disconnects the active RDP or VNC session cleanly without closing the tab */
export async function disconnectDesktopTab(tab: Tab): Promise<void> {
  if (tab.kind !== "rdp" && tab.kind !== "vnc") return;
  const connId = tab.connId;
  vncFrameSinks.delete(tab.id);
  tab.connId = null;
  tab.connecting = false;
  tab.lastError = null;
  if (!connId) return;
  if (tab.kind === "rdp") rdpCapsCache.delete(connId);
  if (app.connections[connId]?.status === "connected") record("conn.close", tab.title, { target: paneTarget(tab) });
  delete app.connections[connId];
  await (tab.kind === "rdp" ? api.rdpDisconnect(connId) : api.vncDisconnect(connId)).catch(() => {});
}

/** Reattaches a desktop tab's framebuffer channel to this window after a failed move */
export async function reattachDesktopTab(tab: Tab): Promise<void> {
  if ((tab.kind !== "rdp" && tab.kind !== "vnc") || !tab.connId) return;
  const connId = tab.connId;
  try {
    if (tab.kind === "rdp") {
      await api.rdpAttach(connId, desktopChannel(tab.id));
    } else {
      await api.vncAttach(connId, desktopChannel(tab.id));
    }
  } catch {
    if (app.connections[connId]) app.connections[connId].status = "closed";
  }
}

// The connect reply and the close event can arrive on different channels.
const earlyDesktopCloses = {
  rdp: new Map<string, VncClosedEvent>(),
  vnc: new Map<string, VncClosedEvent>(),
};

function finishDesktopConnect(kind: "vnc" | "rdp", connId: string | null): void {
  const pending = earlyDesktopCloses[kind];
  const closed = connId && pending.get(connId);
  if (connId) pending.delete(connId);
  if (!app.tabs.some(tab => tab.kind === kind && tab.connecting)) pending.clear();
  if (closed && app.connections[closed.connId]) handleDesktopClosed(kind, closed);
}

/** vnc-closed / rdp-closed; a null reason is a clean close (no error shown) */
export function handleDesktopClosed(kind: "vnc" | "rdp", { connId, reason }: VncClosedEvent): void {
  if (kind === "rdp") rdpCapsCache.delete(connId);
  if (!app.tabs.some((tab) => tab.kind === kind && tab.connId === connId)) {
    if (app.tabs.some(tab => tab.kind === kind && tab.connecting)) {
      earlyDesktopCloses[kind].set(connId, { connId, reason });
    }
    return;
  }
  const connection = app.connections[connId];
  if (connection?.status !== "connected") return;
  connection.status = "closed";
  const ended = !!reason?.startsWith("err.rdp.ended");
  for (const tab of app.tabs)
    if (tab.connId === connId) {
      tab.lastError = reason ? errorText(reason) : null;
      tab.sessionEnded = ended;
    }
  if (!reason) return;
  const message = tr("session.labeledError", { label: connection.label, error: errorText(reason) });
  if (reason === "err.rdp.endedSignOut") {
    toast(message, "info");
    return;
  }
  reportLost(connection.label, message);
  for (const tab of app.tabs) if (tab.connId === connId) noteTabError(tab.id, message);
}

const pickViewOnly = ({ desktopOverrides: o }: Tab) => (o?.viewOnly === undefined ? {} : { viewOnly: o.viewOnly });

/** By tab id: the size and DPI scale an RDP connect asks for, so that the session does not start at a default size */
export const desktopSizes = new Map<string, () => { width: number; height: number; scaleFactor?: number } | null>();

/**
 * Signs in to a remote desktop's jump host with the usual prompts (host key, password, 2FA).
 * undefined: no jump host (or the backend reports why it cannot be used); null: cancelled or failed.
 */
async function desktopJump(jumpProfileId: string | null | undefined, owner?: string): Promise<string | null | undefined> {
  const p = app.profiles.find((x) => x.id === jumpProfileId);
  if (!p || (p.protocol ?? "ssh") !== "ssh") return undefined;
  const connId = await connectSsh({ ...profileReq(p), forwardAgent: false, forwardX11: false }, p.name, owner);
  if (connId) {
    connWarnings.delete(connId);
    connKex.delete(connId);
  }
  return connId;
}

/** Sets up a VNC remote desktop connection (first connection or reconnect) */
export async function connectVncTab(tab: Tab): Promise<void> {
  if (!tab.vncReq || tab.connecting) return;
  tab.connecting = true;
  tab.lastError = null;
  const base = { ...currentReq(tab.vncReq, (p) => p === "vnc"), ...pickViewOnly(tab) };
  let secret: string | null = base.secret ?? null;
  let saveSecret = base.saveSecret;
  let connId: string | null = null;
  let meta: { width: number; height: number; name: string; viewOnly?: boolean } | null = null;
  let jumpConnId: string | null | undefined;
  try {
    for (;;) {
      try {
        // Signed in once; every retry below uses the same connection
        jumpConnId ??= await desktopJump(base.jumpProfileId, tab.id);
        if (jumpConnId === null) break;
        const res = await api.vncConnect({ ...base, secret, saveSecret, ...(jumpConnId ? { jumpConnId } : {}) }, desktopChannel(tab.id));
        if (res.status === "connected") {
          connId = res.connId;
          meta = { width: res.width, height: res.height, name: res.name, viewOnly: base.viewOnly };
          if (saveSecret) void loadProfiles();
          break;
        }
        if (res.status === "certUntrusted") {
          if (!(await ask<boolean>({ type: "tlsCert", info: res }, tab.id))) break;
          await api.vncTrustCert(res.host, res.port, res.fingerprint);
          continue;
        }
        const a = await askTargetSecret(tab, base.profileId, res.status === "authFailed" ? errorText(res.message) : null, saveSecret);
        if (!a) {
          connId = null;
          break;
        }
        secret = a.secret;
        saveSecret = a.save;
      } catch (e) {
        tab.lastError = errorText(e);
        const message = tr("session.labeledError", { label: tab.title, error: tab.lastError });
        toast(message, "error");
        noteTabError(tab.id, message);
        connId = null;
        break;
      }
    }
  } finally {
    secret = null;
    tab.connecting = false;
    if (jumpConnId && !connId) void api.sshDisconnect(jumpConnId).catch(() => {});
  }
  adoptOwnConn(tab, "vnc", connId, base, () => {
    tab.vncReq = { ...base, secret: null, saveSecret: false };
    tab.vncMeta = meta;
  });
  finishDesktopConnect("vnc", connId);
}

/** Local monitors as an RDP layout; without a flagged primary the first one is primary */
export function rdpMonitorInputs(chosen: MonitorInfo[]): RdpMonitorInput[] {
  const hasPrimary = chosen.some((m) => m.isPrimary);
  return chosen.map((m, i) => ({
    left: m.x,
    top: m.y,
    width: m.width,
    height: m.height,
    isPrimary: hasPrimary ? m.isPrimary : i === 0,
    scaleFactor: Math.round((m.scaleFactor || 1) * 100),
  }));
}

/** Sets up an RDP remote desktop connection (first connection or reconnect) */
export async function connectRdpTab(tab: Tab): Promise<void> {
  if (!tab.rdpReq || tab.connecting) return;
  tab.connecting = true;
  tab.lastError = null;
  tab.sessionEnded = false;
  await ensureRdpCapsListener();
  const { viewOnly, clipboard } = tab.desktopOverrides ?? {};
  const base = {
    ...currentReq(tab.rdpReq, (p) => p === "rdp"),
    ...(viewOnly === undefined ? {} : { viewOnly }),
    ...(clipboard === undefined ? {} : { clipboard }),
  };
  let secret: string | null = base.secret ?? null;
  let saveSecret = base.saveSecret;
  let connId: string | null = null;
  let meta: { width: number; height: number; name: string; viewOnly?: boolean } | null = null;
  let jumpConnId: string | null | undefined;
  try {
    const size = base.width && base.height ? null : desktopSizes.get(tab.id)?.();
    // DesktopTab enters multi-monitor right after connect in this case: start the session with that layout
    let monitors: RdpMonitorInput[] | undefined;
    if (app.activeId === tab.id && app.profiles.find((p) => p.id === base.profileId)?.rdpMultiMonitor) {
      const list = await api.desktopListMonitors().catch((): MonitorInfo[] => []);
      if (list.length > 1) monitors = rdpMonitorInputs(list);
    }
    for (;;) {
      try {
        if (!base.gateway) {
          jumpConnId ??= await desktopJump(base.jumpProfileId, tab.id);
          if (jumpConnId === null) break;
        }
        const res = await api.rdpConnect(
          {
            ...base,
            ...size,
            ...(jumpConnId ? { jumpConnId } : {}),
            keyboardLayout: base.keyboardLayout || guessRdpKeyboardLayout() || undefined,
            gpuVideo: settings.desktopGpuVideo,
            ...(monitors ? { monitors } : {}),
            secret,
            saveSecret,
          },
          desktopChannel(tab.id),
        );
        if (res.status === "connected") {
          connId = res.connId;
          meta = { width: res.width, height: res.height, name: res.name, viewOnly: base.viewOnly };
          tab.rdpConnectMonitors = !!monitors;
          if (saveSecret) void loadProfiles();
          break;
        }
        if (res.status === "certUntrusted") {
          // Same trust prompt as FTPS: only this exact certificate is pinned for host:port
          if (!(await ask<boolean>({ type: "tlsCert", info: res }, tab.id))) {
            connId = null;
            break;
          }
          await api.rdpTrustCert(res.host, res.port, res.fingerprint);
          continue;
        }
        const a = await askTargetSecret(tab, base.profileId, res.status === "authFailed" ? errorText(res.message) : null, saveSecret);
        if (!a) {
          connId = null;
          break;
        }
        secret = a.secret;
        saveSecret = a.save;
      } catch (e) {
        tab.lastError = errorText(e);
        const message = tr("session.labeledError", { label: tab.title, error: tab.lastError });
        toast(message, "error");
        noteTabError(tab.id, message);
        connId = null;
        break;
      }
    }
  } finally {
    secret = null;
    tab.connecting = false;
    if (jumpConnId && !connId) void api.sshDisconnect(jumpConnId).catch(() => {});
  }
  adoptOwnConn(tab, "rdp", connId, base, () => {
    tab.rdpReq = { ...base, secret: null, saveSecret: false };
    tab.vncMeta = meta;
  });
  finishDesktopConnect("rdp", connId);
}

/** Launched native sessions, to ask for the password again when FreeRDP is refused; no secrets in here */
const nativeLaunches = new Map<string, RdpNativeLaunchRequest>();

/** rdp-native-failed: FreeRDP ended without a session */
export function handleNativeRdpFailed({ launchId, code, detail, badPassword }: RdpNativeFailedEvent): void {
  const req = nativeLaunches.get(launchId);
  nativeLaunches.delete(launchId);
  if (badPassword && req) {
    void launchNativeRdp(req, true);
    return;
  }
  toast([tr("desktop.nativeExit", { code: code ?? "–" }), detail].filter(Boolean).join(" "), "error");
}

/**
 * Launches an RDP session in native FreeRDP 3, prompting for a password via the vault flow if needed.
 * refused: the server did not take the last password, ask before launching.
 */
export async function launchNativeRdp(
  req: RdpNativeLaunchRequest,
  refused = false,
): Promise<"launched" | "cancelled" | "unavailable"> {
  const hostPort = req.port === 3389 ? req.host : `${bracketHost(req.host)}:${req.port}`;
  const label = req.title || (req.username ? `${req.username}@${hostPort}` : hostPort);
  let cur = req;
  let askSecret = refused;
  let launched = false;
  let jumpConnId: string | null | undefined;
  try {
    // Signing in to the jump host first makes no sense without FreeRDP: the embedded client then asks for it
    if (req.jumpProfileId && !req.gateway && (await api.rdpNativeAvailable())) {
      jumpConnId = await desktopJump(req.jumpProfileId);
      if (jumpConnId === null) return "cancelled";
    }
    for (;;) {
      if (askSecret) {
        const ans = await ask<SecretAnswer>({
          type: "secret",
          kind: "password",
          hop: "target",
          target: label,
          error: refused ? tr("err.ssh.badPassword") : null,
          canSave: !!req.profileId,
          save: cur.saveSecret,
        });
        if (!ans) return "cancelled";
        askSecret = false;
        cur = { ...req, secret: ans.secret, saveSecret: ans.save };
      }
      const res = await api.rdpNativeLaunch(jumpConnId ? { ...cur, jumpConnId } : cur);
      if (res.status === "needSecret" || res.status === "authFailed") {
        askSecret = true;
        refused = res.status === "authFailed";
        continue;
      }
      if (res.status === "certUntrusted") {
        // Same trust prompt as the embedded client: only this exact certificate is pinned for host:port
        if (!(await ask<boolean>({ type: "tlsCert", info: res }))) return "cancelled";
        await api.rdpTrustCert(res.host, res.port, res.fingerprint);
        continue;
      }
      if (res.status === "launched") {
        launched = true;
        nativeLaunches.set(res.launchId, { ...req, secret: null });
        const bin = res.binary.split(/[\\/]/).pop() || res.binary;
        toast(tr("desktop.nativeLaunched", { bin }), "success");
        return "launched";
      }
      toast(tr("desktop.nativeUnavailable"), "info");
      return "unavailable";
    }
  } catch (e) {
    toast(tr("session.labeledError", { label, error: errorText(e) }), "error");
    return "cancelled";
  } finally {
    if (jumpConnId && !launched) void api.sshDisconnect(jumpConnId).catch(() => {});
  }
}

// The event may arrive before the IPC response that returns the connection.
const earlySshClosures = new Set<string>();

function registerSsh(connId: string, label: string, req: ConnectRequest): boolean {
  const { profileId } = req;
  const kex = connKex.get(connId);
  connKex.delete(connId);
  if (earlySshClosures.delete(connId)) {
    connWarnings.delete(connId);
    return false;
  }
  app.connections[connId] = { label, profileId, status: "connected", ...(kex ? { kex } : {}), address: connAddress(req) };
  for (const w of connWarnings.get(connId) ?? []) {
    // The same profile reconnecting doesn't repeat a warning already shown this session
    const seen = `${profileId ?? label}|${w}`;
    if (shownWarnings.has(seen)) continue;
    shownWarnings.add(seen);
    showWarning(w, label, profileId);
  }
  connWarnings.delete(connId);
  return true;
}

/** Binds a new connection to the tab: shells reopen, the file panel (keyed by connId) refreshes */
function attachConn(tab: Tab, connId: string, req: ConnectRequest): boolean {
  if (!registerSsh(connId, tab.title, req)) return false;
  tab.req = req;
  const old = tab.connId;
  tab.connId = connId;
  tab.lastError = null;
  for (const p of tab.panes) if (!p.source) resetPane(p);
  // Tabs sharing this connection (e.g. the same profile's SFTP tab) and panes using it as their own source move to the new connection too
  for (const t of app.tabs) {
    if (old && t !== tab && t.connId === old) {
      t.connId = connId;
      t.lastError = null;
      // A duplicated SSH tab on the same connection opens its shells on the new one
      for (const p of t.panes) if (!p.source) resetPane(p);
    }
    for (const p of t.panes)
      if (old && p.source?.kind === "ssh" && p.source.connId === old) {
        p.source.connId = connId;
        resetPane(p);
      }
  }
  let released = Promise.resolve();
  if (old) {
    // Manual reconnect of a live connection: running transfers pause instead of failing when the old one closes
    if (app.connections[old]?.status === "connected") pauseConnTransfers(old);
    rebindConn(old, connId);
    released = releaseConn(old, true);
  }
  // A replaced connection that is still closing holds the ports of the same tunnels
  void released.then(() => {
    void startTunnels(connId, !!old);
  });
  return true;
}

export function handleTermEcho({ termId, remote }: TermEchoEvent): void {
  const p = allPanes().find((p) => p.termId === termId);
  if (p) {
    p.serverEcho = remote;
    return;
  }
  earlyEchoes.set(termId, remote);
  setTimeout(() => earlyEchoes.delete(termId), 30_000);
}

export function handleTermExit(e: TermExitEvent): void {
  const p = allPanes().find((p) => p.termId === e.termId);
  if (!p) {
    // For shells that close immediately the term-exit event may arrive before the invoke response; setPaneTerm catches it.
    earlyTermExits.set(e.termId, e);
    setTimeout(() => earlyTermExits.delete(e.termId), 30_000);
    return;
  }
  endSessionLog(p);
  markExited(p, e.code, e.reason);
}

/** Reconnecting pane connections → function that ends the wait early (for restartPane "try now") */
const paneReconnecting = new Map<string, () => void>();

/**
 * Waits ms; if online is given, also ends when the network returns. The listener is removed each round: when the pane closes
 * the loop ends after at most ms, no listener leaks.
 */
function paneWait(connId: string, ms: number, online = false): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      removeEventListener("online", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (online) addEventListener("online", done);
    paneReconnecting.set(connId, done);
  });
}

async function autoReconnectPaneConn(oldConnId: string, profileId: string, lostMsg: string): Promise<void> {
  if (paneReconnecting.has(oldConnId)) return;
  // Take the request now: if the vault locks while waiting, app.profiles empties
  const profile = app.profiles.find((p) => p.id === profileId);
  if (!profile) return;
  let req = profileReq(profile);
  const epoch = reconnectEpoch;
  paneReconnecting.set(oldConnId, () => {});
  try {
    const stillUsed = () => settings.autoReconnect && epoch === reconnectEpoch && allPanes().some((p) => p.source?.kind === "ssh" && p.source.connId === oldConnId);
    for (const sec of BACKOFF_SEC) {
      await paneWait(oldConnId, sec * 1000);
      if (!stillUsed()) return;
      // No attempt is used up while offline or while the vault is locked
      while (stillUsed() && (!navigator.onLine || vaultClosed())) await paneWait(oldConnId, 5000, true);
      if (!stillUsed()) return;
      req = currentReq(req, (p) => p === "ssh");
      const res = await connectQuiet(req, stillUsed);
      if (!stillUsed()) {
        if (typeof res === "object") api.sshDisconnect(res.connId).catch(() => {});
        return;
      }
      if (typeof res === "object") {
        if (!registerSsh(res.connId, profile.name, req)) continue;
        for (const p of allPanes()) {
          if (p.source?.kind === "ssh" && p.source.connId === oldConnId) {
            p.source.connId = res.connId;
            resetPane(p);
          }
        }
        rebindConn(oldConnId, res.connId);
        void releaseConn(oldConnId, true).then(() => startTunnels(res.connId, true));
        dropLostToast(lostMsg);
        return;
      }
      if (res === "user") break;
    }
  } finally {
    if (epoch === reconnectEpoch) paneReconnecting.delete(oldConnId);
  }
}

/** Connect warnings wait here until the connection is registered (the label is known then) */
const connWarnings = new Map<string, string[]>();
/** Connect warnings already shown, by profile (or label) and warning */
const shownWarnings = new Set<string>();
/** Key exchange names wait here the same way */
const connKex = new Map<string, string>();

const FSI = String.fromCodePoint(0x2068);
const PDI = String.fromCodePoint(0x2069);

/** The label is isolated so an RTL label can't reorder the text around it; noCookie is only informational */
function showWarning(key: string, label: string | undefined, profileId: string | null | undefined): void {
  const text = errorText(key);
  const edit = profileId && key.startsWith("err.x11.xauthMissing") ? app.profiles.find((p) => p.id === profileId) : undefined;
  toast(
    label ? `${FSI}${label}${PDI}: ${text}` : text,
    key.startsWith("err.x11.noCookie") ? "info" : "error",
    15000,
    edit && { label: tr("profile.editTitle"), run: () => openEditor({ profile: edit }) },
  );
}

export async function handleSshSign(e: SignRequest): Promise<void> {
  // Every window hears the request; only the one owning the connection answers (the backend denies after 60 s)
  if (!app.connections[e.connId]) return;
  let allow = false;
  if (app.vault === "unlocked") {
    const body = tr("profile.signConfirm", { host: e.host, key: e.fingerprint });
    allow = canAskHere()
      ? !!(await ask<boolean>({ type: "confirm", title: tr("profile.signTitle"), body, action: tr("profile.signAllow") }))
      : await askDialog(body, { kind: "warning" }).catch(() => false);
  }
  await api.sshSignReply(e.id, allow && app.vault === "unlocked" && !!app.connections[e.connId]).catch(() => {});
}

export function handleSshWarning(e: SshWarningEvent): void {
  const c = app.connections[e.connId];
  // Another window owns the connection and shows it; a warning without one is shown by the main window
  if (!c && (e.connId || tabWindow)) return;
  showWarning(e.message, c?.label, c?.profileId);
}

export function handleSshClosed(e: SshClosedEvent): void {
  const c = app.connections[e.connId];
  if (!c) {
    earlySshClosures.add(e.connId);
    if (earlySshClosures.size > 1024) {
      const oldest = earlySshClosures.values().next().value;
      if (oldest !== undefined) earlySshClosures.delete(oldest);
    }
    return;
  }
  if (c.status === "closed") return;
  c.status = "closed";
  // Clear active/waiting agent states on panes bound to the dropped SSH connection so they don't stay stuck
  for (const tab of app.tabs) {
    for (const p of tab.panes) {
      if (paneConnId(tab, p) === e.connId && p.agent) {
        endAgentWork(p);
        if (p.agent?.state === "working" || p.agent?.state === "blocked") setAgent(p, null);
      }
    }
  }
  if (e.reason) for (const tab of app.tabs) if (tab.connId === e.connId) tab.lastError = errorText(e.reason);
  // On a temporary disconnect the transfer queue and .part files are kept; deleted when the tab closes (releaseConn).
  pauseConnTransfers(e.connId);
  const lostMsg = lossMessage(c.label, e.reason && errorText(e.reason));
  if (e.reason) record("conn.lost", c.label, { target: errorText(e.reason) });
  reportLost(c.label, lostMsg);
  handOverTunnels(c.profileId);
  // reason null: the user closed it; ones we closed ourselves (releaseConn) are already removed from connections
  if (e.reason === null) return;
  reconnectShared(e.connId, c, lostMsg);
}

const lossMessage = (label: string, reason: string | null | undefined): string =>
  reason ? tr("session.connectionLostReason", { label, reason }) : tr("session.connectionLost", { label });

/** A single tab re-establishes the connection (SSH first, else SFTP); attachConn moves the sharing tabs too */
function reconnectShared(connId: string, c: Connection, lostMsg: string): void {
  if (!settings.autoReconnect) return;
  const owner =
    app.tabs.find((t) => t.kind === "ssh" && t.connId === connId) ??
    app.tabs.find((t) => t.kind === "sftp" && t.connId === connId);
  if (owner) {
    const connecting = app.tabs.some((tab) => tab.connId === connId && tab.connecting);
    if (!owner.reconnect && !connecting) void autoReconnect(owner, () => reconnectSshQuiet(owner, lostMsg));
  } else if (c.profileId) {
    const usedByPane = allPanes().some((p) => p.source?.kind === "ssh" && p.source.connId === connId);
    if (usedByPane) void autoReconnectPaneConn(connId, c.profileId, lostMsg);
  }
}

/** Losses of one burst (a network drop) and the toast they share */
interface LostGroup {
  lost: { label: string; message: string }[];
  shown: string;
  until: number;
}
const LOST_BURST_MS = 3_000;
let lostGroups: LostGroup[] = [];

const shownToast = (g: LostGroup) => toasts.find((x) => x.kind === "error" && x.message === g.shown);
const lostText = (g: LostGroup) =>
  g.lost.length === 1
    ? g.lost[0].message
    : tr("session.labeledError", {
        label: tr("session.connectionsLost", { count: g.lost.length }),
        error: g.lost.map((l) => l.label).join(", "),
      });

/**
 * A lost connection: losses less than 3 s apart share one error toast ("N connections lost: a, b") and one OS
 * notification. The toast text changes in place, so History keeps one alert per burst (plus its conn.lost records).
 */
function reportLost(label: string, message: string): void {
  notifyDisconnect(label, message);
  const now = Date.now();
  lostGroups = lostGroups.filter((g) => shownToast(g));
  const g = lostGroups.at(-1);
  const x = g && now < g.until ? shownToast(g) : undefined;
  if (g && x) {
    g.lost.push({ label, message });
    g.until = now + LOST_BURST_MS;
    x.message = g.shown = lostText(g);
    toast(x.message, "error");
  } else {
    lostGroups.push({ lost: [{ label, message }], shown: message, until: now + LOST_BURST_MS });
    toast(message, "error");
  }
}

/** A connection that came back takes its pending error away before it expires */
function dropLostToast(message: string): void {
  const g = lostGroups.find((g) => g.lost.some((l) => l.message === message));
  if (g && g.lost.length > 1) {
    g.lost.splice(g.lost.findIndex((l) => l.message === message), 1);
    const x = shownToast(g);
    if (x) x.message = g.shown = lostText(g);
    return;
  }
  if (g) lostGroups = lostGroups.filter((other) => other !== g);
  for (const x of toasts.filter((x) => x.kind === "error" && x.message === message)) dismiss(x.id);
}

/** SSH connections with a probe in flight (one ping at a time per connection) */
const probing = new Set<string>();
let lastProbe = 0;

/**
 * After sleep or a network change a dead connection looks alive until keepalive gives up (minutes): ping every live SSH
 * connection, the backend closes the dead ones (ssh-closed → auto reconnect). Connections with a running transfer are
 * skipped: queued transfer data could delay the reply past the probe timeout and close a healthy connection.
 */
export function probeConnections(): void {
  // Offline a ping can only time out and close a session the network may still bring back; "online" probes again
  if (!navigator.onLine) return;
  lastProbe = Date.now();
  for (const { connId } of liveConnections()) {
    if (
      probing.has(connId) ||
      keepaliveOff(connId) ||
      transfers.some((t) => t.status === "running" && (t.connId === connId || t.dstConnId === connId))
    )
      continue;
    probing.add(connId);
    // A failed probe (connection already gone, vault locked) changes nothing: ssh-closed reports real losses.
    api
      .sshProbe(connId)
      .catch(() => {})
      .finally(() => probing.delete(connId));
  }
}
/** Focus fires on every window switch: probe at most every 30 s for it (a network change probes at once) */
const probeOnFocus = (): void => {
  if (Date.now() - lastProbe >= 30_000) probeConnections();
};
/** keepaliveSecs: 0 is for devices that don't answer keepalive requests: a probe would close them */
function keepaliveOff(connId: string): boolean {
  const profileId = app.connections[connId]?.profileId;
  const profile = app.profiles.find((p) => p.id === profileId);
  const req = profile ? resolveProfile(profile) : app.tabs.find((t) => t.connId === connId)?.req;
  return req?.keepaliveSecs === 0;
}
addEventListener("online", probeConnections);
addEventListener("focus", probeOnFocus);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") probeOnFocus();
});

// ---- Automatic reconnect ----

const BACKOFF_SEC = [2, 5, 10, 20, 30, 30];
export const RECONNECT_TRIES = BACKOFF_SEC.length;
/** Ends a pending reconnect wait at once (Try now / Cancel / tab closed) */
const wakers = new Map<string, () => void>();
let reconnectEpoch = 0;

$effect.root(() => {
  $effect(() => {
    if (settings.autoReconnect) return;
    untrack(() => {
      // Turning it on again does not make late results of earlier attempts valid.
      reconnectEpoch++;
      let pending = paneReconnecting.size > 0;
      for (const tab of app.tabs) {
        if (!tab.reconnect) continue;
        pending ||= tab.connecting;
        cancelReconnect(tab);
      }
      for (const wake of paneReconnecting.values()) wake();
      paneReconnecting.clear();
      if (pending) void api.sshCancelAutoReconnects().catch((e) => toast(errorText(e), "error"));
    });
  });
});

/** Waits ms, or for the network to return if ms=null; can be woken early via wakers */
function pause(tab: Tab, ms: number | null): Promise<void> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      clearTimeout(timer);
      removeEventListener("online", done);
      wakers.delete(tab.id);
      resolve();
    };
    if (ms === null) addEventListener("online", done);
    else timer = setTimeout(done, ms);
    wakers.set(tab.id, done);
  });
}

export const reconnectNow = (tab: Tab): void => wakers.get(tab.id)?.();

export function cancelReconnect(tab: Tab): void {
  // A running attempt is given up: autoReconnect drops what it still brings
  if (tab.reconnect) tab.connecting = false;
  tab.reconnect = null;
  wakers.get(tab.id)?.();
}

const TOTP_STEP_MS = 30_000;
/** Profile → the last 30 s step whose code a reconnect took */
const totpSteps = new Map<string, number>();

/**
 * Waits for a one-time code no other connection of the profile uses: servers accept each code once, so tabs that
 * reconnect together would reject each other.
 */
function nextTotpCode(profileId: string): Promise<void> {
  const step = Math.max(Math.floor(Date.now() / TOTP_STEP_MS), totpSteps.get(profileId) ?? 0) + 1;
  totpSteps.set(profileId, step);
  return new Promise((done) => setTimeout(done, step * TOTP_STEP_MS + 1000 - Date.now()));
}

/**
 * Connect without dialogs: "user" if the vault data isn't enough (prompt, host key, auth error), "retry" on network/server
 * errors. wanted: whether the reconnect was not cancelled meanwhile.
 */
async function connectQuiet(req: ConnectRequest, wanted: () => boolean): Promise<{ connId: string } | "user" | "retry"> {
  try {
    const attempt = () => api.sshConnect({ ...req, automaticReconnect: true, secret: null, saveSecret: false, jumpSecrets: {} });
    let res = await attempt();
    for (let i = 0; i < 2 && res.status === "authFailed" && res.message === "err.ssh.kiRejected"; i++) {
      const id = res.hop === "target" ? req.profileId : res.jumpId;
      if (!id || !app.profiles.find((p) => p.id === id)?.hasTotp) break;
      await nextTotpCode(id);
      if (!wanted() || vaultClosed()) return "retry";
      res = await attempt();
    }
    if (res.status === "connected") {
      if (res.warnings?.length) connWarnings.set(res.connId, res.warnings);
      if (res.kex) connKex.set(res.connId, res.kex);
      return { connId: res.connId };
    }
    if (res.status === "needInteractive") api.sshAuthCancel(res.pendingId).catch(() => {});
    return "user";
  } catch {
    return "retry";
  }
}

/** A new connection the tab can take over (false: it closed meanwhile) or drop */
type QuietResult = { adopt: () => boolean; drop: () => void } | "user" | "retry";

async function reconnectSshQuiet(tab: Tab, lostMsg: string): Promise<QuietResult> {
  if (!tab.req) return "user";
  const req = currentReq(tab.req, (p) => p === "ssh");
  const r = tab.reconnect;
  const res = await connectQuiet(req, () => tab.reconnect === r && app.tabs.some((x) => x.id === tab.id));
  if (typeof res !== "object") return res;
  return {
    adopt: () => {
      if (!attachConn(tab, res.connId, req)) return false;
      dropLostToast(lostMsg);
      return true;
    },
    drop: () => void api.sshDisconnect(res.connId).catch(() => {}),
  };
}

async function autoReconnect(tab: Tab, attempt: () => Promise<QuietResult>): Promise<void> {
  tab.reconnect = { attempt: 0, at: null, offline: false };
  const r = tab.reconnect; // reactive proxy: its identity tells cancel from a new loop
  // Cancel or closing the tab sets tab.reconnect to null
  const alive = () => settings.autoReconnect && tab.reconnect === r && app.tabs.some((t) => t.id === tab.id);
  for (const [i, sec] of BACKOFF_SEC.entries()) {
    Object.assign(r, { attempt: i + 1, at: Date.now() + sec * 1000 });
    await pause(tab, sec * 1000);
    // Connections are rejected while the vault is locked: wait for unlock without using up an attempt
    while (alive() && (!navigator.onLine || vaultClosed())) {
      Object.assign(r, { at: null, offline: !navigator.onLine });
      await pause(tab, navigator.onLine ? 2000 : null);
    }
    if (!alive()) return;
    Object.assign(r, { at: null, offline: false });
    tab.connecting = true;
    const res = await attempt();
    if (tab.reconnect === r) tab.connecting = false; // else cancelled: the flag may belong to a newer attempt
    if (!alive()) {
      if (typeof res === "object") res.drop();
      return;
    }
    if (typeof res === "object" && res.adopt()) {
      tab.reconnect = null;
      return;
    }
    if (res === "user") break;
  }
  // Attempts are over or user input is needed: the normal "Connection lost / Reconnect" shows
  if (alive()) tab.reconnect = null;
}

// ---- Session recording ----

/**
 * "Log sessions automatically" request for the pane's next shell: SSH, Telnet and Serial profiles only.
 * Each shell (also after a reconnect or restart) gets its own new file.
 */
export function autoLogFor(tab: Tab, pane: Pane): AutoLog | undefined {
  const src = pane.source;
  const profileId = src
    ? src.kind !== "local" && src.profileId
    : tab.kind === "ssh"
      ? tab.req?.profileId
      : tab.kind === "telnet"
        ? tab.telnet?.profileId
        : tab.kind === "serial" && tab.serial?.profileId;
  const p = profileId ? app.profiles.find((x) => x.id === profileId) : undefined;
  if (!p?.autoLog) return undefined;
  return {
    name: p.name,
    dir: settings.autoLogDir,
    plain: settings.autoLogPlain,
    timestamps: settings.autoLogTimestamps,
    utcOffsetMin: -new Date().getTimezoneOffset(),
  };
}

function logStamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

const logFileName = (title: string): string => `${title.replace(/[\\/:*?"<>|\s]+/g, "_")}-${logStamp()}.log`;

/** The recording the user started ended with the shell; the new shell is recorded next to it */
async function continueSessionLog(pane: Pane, termId: string, { path, plain }: { path: string; plain: boolean }): Promise<void> {
  const next = path.replace(/(\.[^.\\/]*)?$/, `-${logStamp()}$1`);
  try {
    const logId = await api.sessionLogStart(termId, next, plain);
    if (pane.termId === termId && pane.manualLog) {
      Object.assign(pane, { logging: true, logPath: next, logId });
      toast(tr("session.logContinues", { path: next }), "info");
    } else void api.sessionLogStop(termId).catch(() => {});
  } catch (e) {
    pane.manualLog = null;
    toast(tr("session.logStartFailed", { error: errorText(e) }), "error");
  }
}

/**
 * The automatic recording's file once the shell is open; null means it already ended (e.g. a write error
 * reported before the pane knew its terminal id), so the badge goes away.
 */
export function setPaneLogPath(pane: Pane, termId: string, path: string | null): void {
  if (pane.termId !== termId || !pane.logging) return; // another shell, or the user stopped it meanwhile
  if (path) pane.logPath = path;
  else pane.logging = false;
}

/** plain: ANSI color/control sequences are stripped */
/** Panes whose recording file is being chosen */
const choosingLog = new Set<string>();

export async function startSessionLog(tab: Tab, pane: Pane, plain: boolean): Promise<void> {
  const termId = pane.termId;
  if (!termId) return toast(tr("session.terminalNotOpen"));
  if (choosingLog.has(pane.id)) return;
  const paneId = pane.id;
  choosingLog.add(paneId);
  const active = () => pane.termId === termId && tab.panes.includes(pane) && app.tabs.includes(tab);
  try {
    const path = await save({
      title: tr("session.saveLogTitle"),
      defaultPath: logFileName(tab.title),
      filters: [{ name: tr("session.logFileFilter"), extensions: ["log", "txt"] }],
    });
    if (!path) return;
    if (!active()) return toast(tr("session.terminalNotOpen"));
    const logId = await api.sessionLogStart(termId, path, plain);
    if (active()) Object.assign(pane, { logging: true, logPath: path, logId, manualLog: { path, plain } });
    else void api.sessionLogStop(termId).catch((e) => toast(errorText(e), "error"));
  } catch (e) {
    toast(tr("session.logStartFailed", { error: errorText(e) }), "error");
  } finally {
    choosingLog.delete(paneId);
  }
}

/** Shortcut: stops a recording, or starts a plain-text one (asks for the file) */
export function toggleRecording(tab: Tab, pane: Pane): void {
  if (pane.logging) stopSessionLog(pane);
  else if (pane.termId && !pane.connecting && !pane.exited) void startSessionLog(tab, pane, true);
}

export function stopSessionLog(pane: Pane): void {
  pane.manualLog = null;
  endSessionLog(pane);
}

/** The shell ended: a recording the user started goes on with the next one */
function endSessionLog(pane: Pane): void {
  if (!pane.logging) return;
  pane.logging = false;
  if (pane.termId) api.sessionLogStop(pane.termId).catch((e) => toast(errorText(e), "error"));
}

/** The backend could not write a recording (session-log-error); a stopped or replaced one's late error is only
 * reported, the current recording goes on. Without an id (automatic recording) the terminal had no other log yet. */
export function sessionLogFailed(pane: Pane, { logId, message }: SessionLogErrorEvent): void {
  if (pane.logging && (pane.logId == null || pane.logId === logId)) Object.assign(pane, { logging: false, manualLog: null });
  toast(errorText(message), "error");
}

export function openSearch(pane: Pane): void {
  pane.searchSeq++;
}

// ---- Restoring tabs ----

let queueKey = $state<string | null>(null);
let restoringQueue = false;

let deferredTransfers = $state.raw<ReturnType<typeof readPending>>([]);

/** While true, changes wait: a queue of thousands must not be written again after each of its small files */
let queueHeld = $state(false);
let savedQueue = "";
let queueLost = false;

function saveQueue(): boolean {
  if (!queueKey || app.vault !== "unlocked" || tabWindow || app.profilesStatus !== "ready") return false;
  const items = pendingTransfers((id) => app.connections[id]?.profileId ?? undefined);
  items.push(...deferredTransfers);
  const next = items.length ? JSON.stringify(items) : null;
  if (savedQueue === `${queueKey} ${next}`) return false;
  savedQueue = `${queueKey} ${next}`;
  const lost = !writeStore(queueKey, next);
  // The older queue is still stored: after a restart it would offer what is long done
  if (lost && !queueLost) toast(tr("transfers.queueNotSaved"), "error");
  queueLost = lost;
  return true;
}
addEventListener("pagehide", saveQueue);

$effect.root(() => {
  $effect(() => {
    if (queueHeld || !saveQueue()) return;
    untrack(() => (queueHeld = true));
    // Writing a long queue takes longer; closing the window saves it at once
    setTimeout(() => (queueHeld = false), untrack(() => transfers.length) > 1_000 ? 5_000 : 1_000);
  });
});

/** The profile whose server holds the part of an upload or a copy between servers */
const partProfile = (item: (typeof deferredTransfers)[number]) => (item.direction === "remote" ? item.target : item.profile) ?? "";

$effect.root(() => {
  $effect(() => {
    if (!queueKey || app.vault !== "unlocked") return;
    for (const item of deferredTransfers) {
      const conn = item.discard && item.id && liveConn(partProfile(item));
      if (!conn) continue;
      deferredTransfers = deferredTransfers.filter((x) => x !== item);
      void api.transferDiscard(item.id!, conn).catch((e) => console.error("transfer_discard", e));
    }
  });
});

/** The restore was declined: parts on this computer go now, those on a server at the next connection to its profile */
function discardSaved(items: typeof deferredTransfers): void {
  // Still in the queue: restored before a lock
  const gone = items.filter((item) => item.id && !transfers.some((t) => t.id === item.id));
  for (const { id, direction } of gone) {
    if (direction === "download") void api.transferDiscard(id!).catch((e) => console.error("transfer_discard", e));
  }
  deferredTransfers = [...deferredTransfers, ...gone.filter((x) => x.direction !== "download" && canPause(x.protocol)).map((x) => ({ ...x, discard: true }))];
}

async function restoreQueue(vault: string, gen: number) {
  const key = "xaxa.pending." + vault;
  if (queueKey === key || restoringQueue) return;
  restoringQueue = true;
  try {
    const pending = readPending(readStore(key));
    const saved = pending.filter((item) => !item.discard);
    deferredTransfers = pending.filter((item) => item.discard);
    const active = () => gen === vaultGen && app.vault === "unlocked";
    if (!saved.length || !await askDialog(tr("transferQueue.restore", { n: saved.length }), { kind: "warning" })) {
      if (!active()) return;
      discardSaved(saved);
      queueKey = key;
      return;
    }
    const tried = new Set<string>();
    async function connection(identity: string, protocol: string) {
      const p = app.profiles.find((profile) => profile.id === identity);
      if (!p || !active()) return null;
      const proto = p.protocol ?? "ssh";
      if (proto !== "ssh" && !isFileProtocol(proto)) return null;
      const expected = proto === "ssh" ? "sftp" : proto.startsWith("ftp") ? "ftp" : proto.startsWith("webdav") ? "webdav" : "s3";
      if (protocol !== expected) return null;
      if (!liveConn(p.id) && !tried.has(identity)) {
        tried.add(identity);
        await openProfile(p, "sftp");
      }
      return active() ? liveConn(p.id) : null;
    }
    // A lock stops the restore: only what is not restored yet stays saved, so the next unlock does not queue it twice
    const stop = (i: number) => writeStore(key, JSON.stringify([...deferredTransfers, ...saved.slice(i)]));
    for (const [i, item] of saved.entries()) {
      if (!active()) return stop(i);
      const id = await connection(item.profile, item.protocol);
      if (!id) {
        deferredTransfers = [...deferredTransfers, item];
        continue;
      }
      const dst = item.direction === "remote" && item.target ? await connection(item.target, "sftp") : null;
      if (!active()) return stop(i);
      if (item.direction === "remote" && !dst) deferredTransfers = [...deferredTransfers, item];
      else await restoreTransfer(item, id, dst ?? undefined);
    }
    if (active()) queueKey = key;
    else stop(saved.length);
  } finally {
    restoringQueue = false;
  }
}

const SESSION_KEY = "xaxa.session";

/** Only the profile id and local shell path are stored: no host, user name or secrets */
export interface SavedTab {
  projectSpace?: boolean;
  focused?: number;
  kind: TabKind;
  shell: string | null;
  /** Serial port: device path, baud rate and line settings (not secret; older records have no line settings) */
  serial?: Partial<SerialTarget> | null;
  /** Telnet: host, port and the profile it was opened from */
  telnet?: { host: string; port: number; profileId?: string } | null;
  profileId: string | null;
  panes: number;
  layout: Layout;
  /** Old records: only the orientation instead of a layout */
  orientation?: unknown;
  sidePanel: boolean;
  /** Pane ratios (stored only if the user resized) */
  sizes?: { cols: number[]; rows: number[] };
  /** Index of the zoomed pane */
  zoomed?: number;
  /** Panes with their own source (in order; null: the tab's source). Only the shell id and profile id are stored */
  sources?: (SavedSource | null)[];
  /** Tab name given by the user (only if renamed) */
  title?: string;
  /** Tab color chosen for this tab only */
  color?: ProfileColor;
  /** Pane names given by the user (in order; null: automatic) */
  paneNames?: (string | null)[];
  /** Local panes' last folders (in order; null: unknown or not a local pane); never a remote path */
  cwds?: (string | null)[];
  /** Local panes with a folder where Claude Code ran (in order; null: none); only this marker, no agent state or text */
  resume?: ("claude-code" | null)[];
  /** Per-pane muted flags (in order; stored only when at least one pane is muted) */
  muted?: boolean[];
  /** Pinned to the front of the tab bar (stored only when pinned) */
  pinned?: boolean;
}
type SavedSource = { kind: "local"; shell: string | null } | { kind: "ssh" | "telnet"; profileId: string };

const savedSource = (p: Pane): SavedSource | null =>
  p.source?.kind === "local"
    ? { kind: "local", shell: p.source.shell }
    : p.source
      ? { kind: p.source.kind, profileId: p.source.profileId }
      : null;
interface SavedSession {
  tabs: SavedTab[];
  active: number;
}

/** Nothing is written until restore finishes (an empty initial list must not overwrite the previous session) */
const session = $state({ restored: false, closing: false });
function newRestoreProgress() {
  return {
    started: false,
    next: 0,
    activeId: null as string | null,
    pending: [] as { tabId: string; paneId: string; profileId: string }[],
    /** Tabs left out: their session was deleted, or the entry is damaged */
    skipped: 0,
  };
}
let restoreProgress = newRestoreProgress();

function snapshot(panes?: string[][]): SavedSession {
  const out: SavedSession = { tabs: [], active: -1 };
  for (const id of app.order) {
    const t = app.tabs.find((x) => x.id === id);
    if (!t) continue;
    const profileId = tabReq(t)?.profileId ?? null;
    if ((t.kind === "ssh" || t.kind === "sftp" || ownsConn(t.kind)) && !profileId) continue; // quick connection
    panes?.push(t.panes.map((p) => p.id));
    if (id === app.activeId) out.active = out.tabs.length;
    const cwds = t.panes.map((p) => (isLocalPane(t, p) && p.localCwd) || null);
    const resume = t.panes.map((p, k) =>
      cwds[k] && (p.agent?.app === "claude-code" || p.agent?.app === "claude" || p.resumeAgent) ? "claude-code" : null,
    );
    out.tabs.push({
      kind: t.kind,
      ...(t.kind === "local" && t.projectSpace !== undefined ? { projectSpace: t.projectSpace } : {}),
      ...(t.projectSpace ? { focused: t.panes.findIndex((p) => p.id === t.focusedPane) } : {}),
      shell: t.kind === "local" ? t.shell : null,
      ...(t.kind === "serial" && t.serial ? { serial: { ...t.serial } } : {}),
      ...(t.kind === "telnet" && t.telnet ? { telnet: { ...t.telnet } } : {}),
      profileId,
      panes: t.panes.length,
      layout: { ...t.layout },
      sidePanel: t.sidePanel,
      ...(t.sizes && (t.sizes.cols.length || t.sizes.rows.length)
        ? { sizes: { cols: [...t.sizes.cols], rows: [...t.sizes.rows] } }
        : {}),
      ...(t.zoomed && t.panes.some((p) => p.id === t.zoomed)
        ? { zoomed: t.panes.findIndex((p) => p.id === t.zoomed) }
        : {}),
      ...(t.panes.some((p) => p.source) ? { sources: t.panes.map(savedSource) } : {}),
      ...(t.renamed ? { title: t.title } : {}),
      ...(t.color ? { color: t.color } : {}),
      ...(t.panes.some((p) => p.name) ? { paneNames: t.panes.map((p) => p.name ?? null) } : {}),
      ...(cwds.some((c) => c) ? { cwds } : {}),
      ...(resume.some((r) => r) ? { resume } : {}),
      ...(t.panes.some((p) => p.muted) ? { muted: t.panes.map((p) => !!p.muted) } : {}),
      ...(t.pinned ? { pinned: true } : {}),
    });
  }
  for (const w of otherWindows.values()) out.tabs.push(...(w.tabs ?? []));
  return out;
}

/** This window's tabs as the session record stores them: a tab window reports them to the main window, which saves them */
export const sessionTabs = (): SavedTab[] => snapshot().tabs;

const previousOutput = new Map<string, string>();
export function takePreviousOutput(id: string) {
  const text = previousOutput.get(id);
  previousOutput.delete(id);
  return text;
}

async function saveScrollback() {
  if (tabWindow || app.vault !== "unlocked" || !settings.restoreTabs || !settings.restoreScrollback) return;
  const panes: string[][] = [];
  const layout = JSON.stringify(snapshot(panes));
  let remaining = 1024 * 1024;
  // recentText is synchronous: the layout cannot change between the snapshot and the text
  const output = panes.map((group) =>
    group.map((id) => {
      const tail = (remaining ? paneActions.get(id)?.recentText?.() : "")?.slice(-Math.min(remaining, 65536)) ?? "";
      remaining -= tail.length;
      return tail;
    }),
  );
  await api.scrollbackWrite(JSON.stringify({ layout, output }));
}

$effect.root(() => {
  let enabled = false;
  $effect(() => {
    if (tabWindow || app.vault !== "unlocked") return;
    const next = settings.restoreTabs && settings.restoreScrollback;
    if (enabled && !next) void api.scrollbackWrite(null).catch((e) => toast(errorText(e), "error"));
    enabled = next;
  });
});

async function refreshFinalLocalCwds(): Promise<void> {
  if (tabWindow || app.vault !== "unlocked" || !settings.restoreTabs) return;
  const targets = new Map<string, Pane>();
  for (const t of app.tabs) {
    for (const p of t.panes) {
      if (isLocalPane(t, p) && p.termId && !p.exited && !p.remoteHost && p.cwdState !== "reported") {
        targets.set(p.termId, p);
      }
    }
  }
  if (!targets.size) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const map = await Promise.race([
    api.localTermCwd([...targets.keys()]).catch(() => null),
    new Promise<null>((r) => (timer = setTimeout(() => r(null), 500))),
  ]).finally(() => clearTimeout(timer));
  if (!map || typeof map !== "object") return;
  for (const [termId, raw] of Object.entries(map)) {
    const pane = targets.get(termId);
    if (!pane || pane.termId !== termId || pane.remoteHost || pane.cwdState === "reported") continue;
    const dir = typeof raw === "string" ? localCwd(raw) : null;
    if (dir) setLocalCwd(pane, dir, null);
  }
}

let saveTimer: ReturnType<typeof setTimeout> | undefined;
let savePendingSince = 0;
let lastScheduled = "";
let lastSaved: string | null = null;
function clearPendingSessionSave(): void {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  savePendingSince = 0;
}
function flushSession(): void {
  clearPendingSessionSave();
  if (tabWindow || !settings.restoreTabs || !session.restored || session.closing) return;
  const next = JSON.stringify(snapshot());
  lastScheduled = next;
  if (next === lastSaved) return;
  writeStore(SESSION_KEY, next);
  lastSaved = readStore(SESSION_KEY);
}
addEventListener("beforeunload", flushSession);
addEventListener("pagehide", flushSession);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") flushSession();
});

$effect.root(() => {
  $effect(() => {
    const t = activeTab();
    if (t?.bell) t.bell = false;
    const p = t ? focusedPane(t) : undefined;
    if (p?.unread) p.unread = false;
  });
  // The sidebar's visibility and view survive a restart (tab windows have no sidebar)
  $effect(() => {
    if (tabWindow) return;
    writeStore(SIDEBAR_OPEN_KEY, app.sidebarOpen ? "1" : "0");
    writeStore(SIDEBAR_VIEW_KEY, app.sidebarView);
  });
  $effect(() => {
    if (tabWindow) return;
    if (!settings.restoreTabs) {
      clearPendingSessionSave();
      lastScheduled = "";
      lastSaved = null;
      writeStore(SESSION_KEY, null);
      return;
    }
    if (!session.restored) return;
    // Agent states change often and re-run this (the resume marker reads them): only a change of the record is written
    const next = JSON.stringify(snapshot());
    if (next === lastScheduled) return;
    lastScheduled = next;
    const now = Date.now();
    if (!savePendingSince) savePendingSince = now;
    clearTimeout(saveTimer);
    // Debounce 500 ms, capped at 800 ms maxWait so cascading CWD probes / status updates never starve session saves
    const wait = Math.max(0, Math.min(500, 800 - (now - savePendingSince)));
    saveTimer = setTimeout(flushSession, wait);
  });
});

function loadSession(): SavedSession | null {
  try {
    const v = JSON.parse(readStore(SESSION_KEY) ?? "null");
    return v && Array.isArray(v.tabs) ? v : null;
  } catch {
    return null;
  }
}

/** Missing (older records) or unknown line settings fall back to the defaults (8N1, no flow control) */
function savedSerialSettings(raw: Partial<SerialTarget> | null | undefined): SerialSettings & { view?: SerialView } {
  const pick = <T>(v: unknown, ok: readonly T[], d: T): T => (ok.includes(v as T) ? (v as T) : d);
  return {
    dataBits: pick(raw?.dataBits, SERIAL_DATA_BITS, SERIAL_DEFAULTS.dataBits),
    parity: pick(raw?.parity, SERIAL_PARITIES, SERIAL_DEFAULTS.parity),
    stopBits: pick(raw?.stopBits, SERIAL_STOP_BITS, SERIAL_DEFAULTS.stopBits),
    flowControl: pick(raw?.flowControl, SERIAL_FLOW_CONTROLS, SERIAL_DEFAULTS.flowControl),
    ...(raw?.view
      ? {
          view: {
            reopen: raw.view.reopen === true,
            hex: raw.view.hex === true,
            echo: raw.view.echo === true,
            lineEnd: pick(raw.view.lineEnd, ["CR", "LF", "CRLF"], "CR"),
          },
        }
      : {}),
  };
}

/** Pane sources in the record come from outside: only known forms; a deleted profile falls back to the tab's source */
function restoreSources(tab: Tab, raw: unknown, sshLater: [Pane, Profile][]): void {
  if (!Array.isArray(raw)) return;
  tab.panes.forEach((pane, k) => {
    const src: unknown = raw[k];
    if (!src || typeof src !== "object") return;
    const { kind, shell, profileId } = src as Record<string, unknown>;
    if (kind === "local" && (shell === null || typeof shell === "string")) {
      const known = shell ? app.shells.find((x) => x.id === shell) : undefined;
      pane.source = shell && !known ? { kind: "local", shell, title: shell.split(/[\\/]/).pop() || shell } : localSource(known ?? null);
    } else if (kind === "ssh" && typeof profileId === "string") {
      const profile = app.profiles.find((p) => p.id === profileId);
      if (!profile) return;
      pane.connecting = true; // the tab's shell must not open; the connection is set up later
      sshLater.push([pane, profile]);
    } else if (kind === "telnet" && typeof profileId === "string") {
      const profile = app.profiles.find((p) => p.id === profileId && p.protocol === "telnet");
      if (profile) pane.source = telnetSource(profile);
    }
  });
}

const RESTORE_WAIT_MS = 5_000;
/** Resolves once the tab (a pane: no tabId) has been connecting for a while with no dialog open for it (for anything) */
async function restoreGiveUp(tabId?: string): Promise<void> {
  const asks = (p: { owner?: unknown } | null | undefined) => !!p && (!tabId || p.owner === tabId);
  do await new Promise((r) => setTimeout(r, RESTORE_WAIT_MS));
  while (asks(prompt.current) || promptQueue.some(asks));
}

/** Opens a saved session's tabs in order (used by both startup restore and named workspaces). Returns true if locked mid-open. */
async function openSavedTabs(
  saved: SavedSession,
  progress = newRestoreProgress(),
  output?: string[][],
): Promise<boolean> {
  const owner = restoreProgress;
  const interrupted = () => owner !== restoreProgress || app.vault !== "unlocked";
  await shellsLoaded;
  if (interrupted()) return true;
  const sshLater: [Pane, Profile][] = [];
  // After unlock, connect only panes that still exist, with the current profiles.
  async function connectPending(): Promise<boolean> {
    while (progress.pending.length) {
      if (interrupted()) return false;
      const { tabId, paneId, profileId } = progress.pending[0];
      const tab = app.tabs.find((t) => t.id === tabId);
      const pane = tab?.panes.find((p) => p.id === paneId);
      if (tab && pane && pane.connecting) {
        const profile = app.profiles.find((p) => p.id === profileId);
        if (!profile) {
          pane.connecting = false;
          resetPane(pane);
        } else {
          let waiting = true;
          const opening = openInPane(tab, pane, { kind: "ssh", profile }).then((ok) => {
            if (ok) return true;
            if (waiting && interrupted()) return false;
            // Shown as a lost connection with Reconnect: falling back to the tab's shell would forget the pane's server
            if (tab.panes.includes(pane) && !pane.source && !pane.connecting)
              setSource(pane, { kind: "ssh", connId: `unconnected-${crypto.randomUUID()}`, profileId: profile.id, title: profile.name });
            return true;
          });
          // Like a tab, a slow server goes on connecting in the background
          const settled = await Promise.race([opening, restoreGiveUp().then(() => true)]);
          waiting = false;
          if (!settled) {
            pane.connecting = true;
            return false;
          }
        }
      }
      progress.pending.shift();
    }
    return !interrupted();
  }
  if (!(await connectPending())) return true;
  for (const [i, s] of saved.tabs.entries()) {
    if (i < progress.next) continue;
    if (interrupted()) return true;
    progress.next = i + 1;
    progress.skipped++; // until its tab is open
    if (!s || typeof s !== "object") continue;
    let pending: Promise<void> = Promise.resolve();
    const known = new Set(app.tabs.map((t) => t.id));
    if (s.kind === "local") {
      openLocal(shellById(typeof s.shell === "string" && s.shell ? s.shell : null));
    } else if (s.kind === "forwards") {
      openForwards();
    } else if (s.kind === "serial") {
      const port = typeof s.serial?.port === "string" ? s.serial.port : "";
      const baud = Number(s.serial?.baud);
      if (!port || !Number.isInteger(baud) || baud <= 0) continue;
      const profile = app.profiles.find((x) => x.id === s.serial?.profileId && x.protocol === "serial");
      // The profile also carries automatic logging and the expect rules
      if (profile) pending = openProfile(profile);
      else openSerial(port, baud, savedSerialSettings(s.serial));
    } else if (s.kind === "ssh" || s.kind === "sftp") {
      const p = app.profiles.find((x) => x.id === s.profileId);
      if (!p) continue;
      pending = openProfile(p, s.kind);
    } else if (ownsConn(s.kind)) {
      const p = app.profiles.find((x) => x.id === s.profileId);
      if (!p) continue;
      pending = openProfile(p, "ssh");
    } else if (s.kind === "telnet") {
      const host = typeof s.telnet?.host === "string" ? s.telnet.host.trim() : "";
      const port = Number(s.telnet?.port);
      if (!host || !Number.isInteger(port) || port < 1 || port > 65535) continue;
      const profileId = typeof s.telnet?.profileId === "string" ? s.telnet.profileId : undefined;
      addTab({ kind: "telnet", title: host, telnet: { host, port, ...(profileId ? { profileId } : {}) } });
    } else continue;
    // The entry's own tab: a FreeRDP launch adds one only if it falls back to the embedded client, after the launch
    const created = () => app.tabs.filter((t) => !known.has(t.id)).at(-1);
    let tab = created();
    if (!tab) {
      await pending;
      if (interrupted()) {
        if (!created()) progress.next = i;
        progress.skipped--;
        return true;
      }
      tab = created();
    }
    progress.skipped--; // a FreeRDP window needs no tab
    if (!tab) continue;
    if (!tab.connId && tab.connecting) tab.restored = "connecting";
    if (tab.kind === "local" || tab.kind === "ssh") {
      let n = Math.min(MAX_PANES, Math.max(1, Math.trunc(Number(s.panes)) || 1));
      const valid = validLayout(s.layout);
      if (!valid) n = Math.min(n, MAX_LINE);
      const layout = valid ?? (s.orientation === "col" ? { cols: 1, rows: n } : { cols: n, rows: 1 });
      while (tab.panes.length < n) tab.panes.push(newPane());
      tab.layout = n < capacity(layout) ? shrink(layout, n) : layout;
      if (s.sizes && Array.isArray(s.sizes.cols) && Array.isArray(s.sizes.rows)) {
        tab.sizes = {
          cols: s.sizes.cols.filter((v) => typeof v === "number" && Number.isFinite(v) && v > 0),
          rows: s.sizes.rows.filter((v) => typeof v === "number" && Number.isFinite(v) && v > 0),
        };
      }
      if (typeof s.zoomed === "number" && Number.isInteger(s.zoomed) && tab.panes[s.zoomed]) {
        tab.zoomed = tab.panes[s.zoomed].id;
      }
      if (tab.kind === "local" && typeof s.projectSpace === "boolean") tab.projectSpace = s.projectSpace;
      if (typeof s.focused === "number" && Number.isInteger(s.focused) && tab.panes[s.focused]) {
        tab.focusedPane = tab.panes[s.focused].id;
      }
      restoreSources(tab, s.sources, sshLater);
      // The record comes from outside like the sources: only a plain local folder, and only for a local shell
      const cwds: unknown = s.cwds;
      if (Array.isArray(cwds))
        tab.panes.forEach((p, k) => {
          const c = typeof cwds[k] === "string" ? localCwd(cwds[k]) : null;
          if (c && !p.connecting && isLocalPane(tab, p)) p.localCwd = c;
        });
      const resume: unknown = s.resume;
      if (Array.isArray(resume))
        tab.panes.forEach((p, k) => {
          if (resume[k] === "claude-code" && p.localCwd) p.resumeAgent = "claude-code";
        });
      const names: unknown = s.paneNames;
      if (Array.isArray(names)) tab.panes.forEach((p, k) => typeof names[k] === "string" && renamePane(p, names[k]));
      const muted: unknown = s.muted;
      if (Array.isArray(muted)) tab.panes.forEach((p, k) => { if (muted[k] === true) p.muted = true; });
    }
    const lines = output?.[i];
    if (Array.isArray(lines)) tab.panes.forEach((p, k) => {
      const text = lines[k];
      if (typeof text === "string" && text) previousOutput.set(p.id, text.slice(-65536).replace(/[\x00-\x09\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, ""));
    });
    if (typeof s.color === "string" && Object.hasOwn(COLOR_CLASS, s.color)) tab.color = s.color;
    if (typeof s.sidePanel === "boolean") tab.sidePanel = s.sidePanel;
    if (typeof s.title === "string") renameTab(tab.id, s.title.slice(0, 200));
    if (s.pinned === true && !tab.pinned) toggleTabPin(tab.id); // to the end of the pinned group, like adoptTab
    if (i === saved.active) progress.activeId = tab.id;
    // A server that does not answer must not keep the next tabs waiting; a question to the user does (one at a time)
    let slow = false;
    await Promise.race([pending, restoreGiveUp(tab.id).then(() => (slow = true))]);
    if (slow) tab.restored = "kept";
    if (interrupted() && !app.tabs.some((t) => t.id === tab.id)) {
      progress.next = i;
      return true;
    }
    for (const [pane, profile] of sshLater.splice(0)) {
      progress.pending.push({ tabId: tab.id, paneId: pane.id, profileId: profile.id });
    }
    if (!(await connectPending())) return true;
  }
  const { activeId } = progress;
  if (activeId && app.tabs.some((t) => t.id === activeId)) app.activeId = activeId;
  return false;
}

/** The first time the vault unlocks in this run, opens the last tabs in order (connection dialogs come one by one) */
async function restoreSession(): Promise<void> {
  const progress = restoreProgress;
  if (progress.started) return;
  progress.started = true;
  const interrupted = () => progress !== restoreProgress || app.vault !== "unlocked";
  let lockedMidRestore = false;
  try {
    await shellsLoaded;
    if (interrupted()) {
      lockedMidRestore = true;
      return;
    }
    const saved = settings.restoreTabs ? loadSession() : null;
    if (!saved) return;
    let output: string[][] | undefined;
    if (settings.restoreScrollback) {
      try {
        const data = JSON.parse((await api.scrollbackRead()) ?? "null");
        if (data?.layout === JSON.stringify(saved) && Array.isArray(data.output)) output = data.output;
      } catch (e) {
        if (!interrupted()) toast(errorText(e), "error"); // a lock while reading is no error to show
      }
      if (interrupted()) {
        lockedMidRestore = true;
        return;
      }
    }
    lockedMidRestore = await openSavedTabs(saved, progress, output);
  } finally {
    if (lockedMidRestore) progress.started = false;
    else if (progress === restoreProgress) session.restored = true;
  }
}

// ---- Named Workspaces (saved tab & split-pane layouts; same local-only model as session restore) ----

export interface SavedWorkspace {
  id: string;
  name: string;
  savedAt: number;
  session: SavedSession;
}

const WORKSPACES_KEY = "xaxa.workspaces.v1";
const MAX_WORKSPACES = 20;

function loadWorkspaces(): SavedWorkspace[] {
  try {
    const raw = JSON.parse(readStore(WORKSPACES_KEY) ?? "[]");
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (w): w is SavedWorkspace =>
        !!w &&
        typeof w === "object" &&
        typeof w.id === "string" &&
        typeof w.name === "string" &&
        w.session &&
        Array.isArray(w.session.tabs),
    );
  } catch {
    return [];
  }
}

export const workspaces = $state<SavedWorkspace[]>(loadWorkspaces());

function persistWorkspaces(): void {
  writeStore(WORKSPACES_KEY, JSON.stringify(workspaces));
}

// Another window (a tab window's palette) changed the list: reload, so a write from here does not drop its entries
addEventListener("storage", (e) => {
  if (e.key === null || e.key === WORKSPACES_KEY) workspaces.splice(0, workspaces.length, ...loadWorkspaces());
});

/**
 * Saves the current open tabs and split-pane layouts as a new workspace. A taken name gets a number ("bash (2)").
 * At the limit the oldest workspace is dropped: returned so the caller can say so; undo() takes the save back.
 * skipped: this window's tabs that are not in it (quick connections have no session to open again).
 */
export function saveWorkspace(
  rawName: string,
): { ws: SavedWorkspace; dropped: SavedWorkspace | null; skipped: number; undo: () => void } | null {
  const base = rawName.trim().slice(0, 60);
  if (!base) return null;
  const snap = snapshot();
  if (snap.tabs.length === 0) return null;
  const taken = (n: string) => workspaces.some((w) => w.name.toLowerCase() === n.toLowerCase());
  let name = base;
  for (let i = 2; taken(name); i++) name = `${base} (${i})`;
  const ws: SavedWorkspace = {
    id: `ws-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name,
    savedAt: Date.now(),
    session: snap,
  };
  workspaces.unshift(ws);
  const dropped = workspaces.length > MAX_WORKSPACES ? (workspaces.pop() ?? null) : null;
  persistWorkspaces();
  const undo = () => {
    const i = workspaces.findIndex((w) => w.id === ws.id);
    if (i < 0) return;
    workspaces.splice(i, 1);
    if (dropped && !workspaces.some((w) => w.id === dropped.id)) workspaces.push(dropped);
    persistWorkspaces();
  };
  const elsewhere = [...otherWindows.values()].reduce((n, w) => n + (w.tabs?.length ?? 0), 0);
  return { ws, dropped, skipped: app.tabs.length + elsewhere - snap.tabs.length, undo };
}

/** Deletes a workspace; the returned undo puts it back in its place (null if not found) */
export function deleteWorkspace(id: string): (() => void) | null {
  const idx = workspaces.findIndex((w) => w.id === id);
  if (idx < 0) return null;
  const [ws] = workspaces.splice(idx, 1);
  persistWorkspaces();
  return () => {
    if (workspaces.some((w) => w.id === ws.id)) return;
    workspaces.splice(Math.min(idx, workspaces.length), 0, ws);
    persistWorkspaces();
  };
}

export async function openWorkspace(id: string): Promise<boolean> {
  const ws = workspaces.find((w) => w.id === id);
  if (!ws || app.vault !== "unlocked") return false;
  const progress = newRestoreProgress();
  const locked = await openSavedTabs(ws.session, progress);
  const missing = progress.skipped + (locked ? ws.session.tabs.length - progress.next : 0);
  if (missing) toast(tr("palette.workspaceMissing", { count: missing, name: ws.name }), "info", locked ? 0 : 10_000);
  return !locked;
}

// ---- Connect flow and dialogs ----

export type SecretKind = "password" | "passphrase" | "proxyPassword";
function tlsCertInfo(raw: string): TlsCertInfo | null {
  const json = raw.startsWith("err.ftp.certUntrusted|") ? raw.slice("err.ftp.certUntrusted|".length) : null;
  if (!json) return null;
  try {
    const v = JSON.parse(json) as Record<string, string>;
    return { host: v.host, port: Number(v.port), fingerprint: v.fingerprint, reason: v.reason as TlsCertInfo["reason"], previous: v.previous };
  } catch {
    return null;
  }
}
export interface SecretAnswer {
  secret: string;
  save: boolean;
}
export type Prompt =
  /** hop/target: which hop presented the key; viaJump: the chain has a jump host. Answer: true, "once" or false */
  | { type: "hostKeyUnknown"; info: HostKeyInfo; hop: Hop; target: string; viaJump: boolean }
  | { type: "hostKeyChanged"; info: HostKeyInfo; previous: string; hop: Hop; target: string; viaJump: boolean }
  /** Answer: true (pin this certificate) or false */
  | { type: "tlsCert"; info: TlsCertInfo }
  /** save: "Save to vault" as answered before a rejected secret; the dialog starts with it */
  | { type: "secret"; kind: SecretKind; hop: Hop; target: string; error: string | null; canSave: boolean; save?: boolean }
  | {
      type: "interactive";
      hop: Hop;
      target: string;
      name: string;
      instructions: string;
      prompts: InteractivePrompt[];
      /** Profile of the asking hop with a saved TOTP secret: the dialog offers its current code */
      totpProfileId?: string;
    }
  | { type: "vars"; name: string; vars: string[] }
  /** Generic confirmation for an irreversible action (answer: true/false) */
  | { type: "confirm"; title: string; body: string; action: string };
/** owner: the tab that opened the dialog, or the profile its panes wait for (profileWaiters); it is cancelled when they close */
type ActivePrompt = Prompt & { resolve: (v: unknown) => void; owner?: string };

class PromptState {
  // raw: so identity comparison (answer) isn't broken by the proxy
  current = $state.raw<ActivePrompt | null>(null);
}
export const prompt = new PromptState();
const promptQueue: ActivePrompt[] = [];

export function ask<T>(p: Prompt, owner?: string): Promise<T | null> {
  if (vaultClosed() || (owner !== undefined && !app.tabs.some((tab) => tab.id === owner) && !profileWaiters.has(owner))) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const item: ActivePrompt = { ...p, resolve: resolve as (v: unknown) => void, owner };
    if (prompt.current) promptQueue.push(item);
    else prompt.current = item;
  });
}

/** Answers only the request that is still open; a late close event of an old dialog doesn't cancel the new one */
export function answer(p: ActivePrompt, value: unknown): void {
  if (prompt.current !== p) return;
  prompt.current = promptQueue.shift() ?? null;
  p.resolve(value);
}

/** When their owner is gone, open/queued connection dialogs are answered with cancel (null) */
function dismissPrompts(owner: string): void {
  for (let i = promptQueue.length - 1; i >= 0; i--)
    if (promptQueue[i].owner === owner) promptQueue.splice(i, 1)[0].resolve(null);
  if (prompt.current?.owner === owner) answer(prompt.current, null);
}

/** Runs host key, password and authentication steps (jump host included) via dialogs; cancel/error → null */
export async function connectSsh(base: ConnectRequest, target: string, owner?: string): Promise<string | null> {
  // A multi-hop chain has several jump hosts: the backend names the one that asks (jumpId); default is the first one
  let jumpId = base.jumpProfileId ?? "";
  const jumpProfile = () => {
    const p = app.profiles.find((x) => x.id === jumpId);
    return p && resolveProfile(p);
  };
  const label = (hop: Hop): string => {
    const j = jumpProfile();
    return hop === "target" ? target : j ? `${j.username}@${j.host}` : tr("session.jumpHost");
  };
  const auth = (hop: Hop): ConnectRequest["auth"] | undefined => (hop === "target" ? base.auth : jumpProfile()?.auth);
  const keyOf = (hop: Hop): string => (hop === "target" ? "" : jumpId);
  // Secret kind per hop (target: "", jump hosts: their profile id); the default follows the auth method
  const kinds: Record<string, SecretKind> = {};
  const kind = (hop: Hop): SecretKind => kinds[keyOf(hop)] ?? (auth(hop) === "key" ? "passphrase" : "password");
  // Separate per stage: the jump hosts' passwords must be sent again while the target's password is asked
  let secret: string | null = null;
  let jumpSecrets: Record<string, string> = {};
  let saveSecret = false;
  // Only the hop that connects directly uses its proxy, so one proxy password is enough
  let proxySecret: string | null = null;
  let saveProxySecret = false;
  // Result returned from the needInteractive answer: processed instead of a new sshConnect
  let next: ConnectResult | null = null;
  let interactive = false;
  try {
    for (;;) {
      const proxyReq: Partial<ConnectRequest> = proxySecret === null ? {} : { proxySecret, saveProxySecret };
      const res: ConnectResult = next ?? (await api.sshConnect({ ...base, secret, saveSecret, jumpSecrets, ...proxyReq }));
      next = null;
      switch (res.status) {
        case "connected":
          if (saveSecret || saveProxySecret) void loadProfiles(); // so hasSecret/hasProxySecret update
          if (res.warnings?.length) connWarnings.set(res.connId, res.warnings);
          if (res.kex) connKex.set(res.connId, res.kex);
          return res.connId;
        case "hostKeyUnknown": {
          if (res.hop === "jump" && res.jumpId) jumpId = res.jumpId;
          const hop = { hop: res.hop, target: label(res.hop), viaJump: !!base.jumpProfileId };
          const trust = await ask<boolean | "once">({ type: "hostKeyUnknown", info: res, ...hop }, owner);
          if (!trust) return null;
          await api.sshTrustHostKey(res.host, res.port, res.fingerprint, false, trust === "once");
          break;
        }
        case "hostKeyChanged": {
          if (res.hop === "jump" && res.jumpId) jumpId = res.jumpId;
          const hop = { hop: res.hop, target: label(res.hop), viaJump: !!base.jumpProfileId };
          if (!(await ask<boolean>({ type: "hostKeyChanged", info: res, previous: res.previousFingerprint, ...hop }, owner)))
            return null;
          await api.sshTrustHostKey(res.host, res.port, res.fingerprint, true);
          break;
        }
        case "needInteractive": {
          interactive = true;
          const { pendingId, hop, name, instructions, prompts } = res;
          if (hop === "jump" && res.jumpId) jumpId = res.jumpId;
          const hopProfileId = hop === "target" ? base.profileId : jumpId;
          const totpProfileId = app.profiles.find((p) => p.id === hopProfileId && p.hasTotp)?.id;
          const answers = await ask<string[]>(
            { type: "interactive", hop, target: label(hop), name, instructions, prompts, totpProfileId },
            owner,
          );
          if (!answers) {
            void api.sshAuthCancel(pendingId).catch(() => {});
            return null;
          }
          next = await api.sshAuthRespond(pendingId, answers);
          break;
        }
        case "needSecret":
        case "authFailed": {
          const hop: Hop = res.hop;
          if (hop === "jump" && res.jumpId) jumpId = res.jumpId;
          if (res.status === "needSecret" ? res.kind === "proxyPassword" : res.message === "err.ssh.proxyAuth") {
            const proxy = hop === "target" ? base.proxy : jumpProfile()?.proxy;
            const host = proxy && bracketHost(proxy.host);
            const a: SecretAnswer | null = await ask<SecretAnswer>({
              type: "secret",
              kind: "proxyPassword",
              hop,
              target: proxy ? `${proxy.username}@${host}:${proxy.port}` : label(hop),
              error: res.status === "authFailed" ? errorText(res.message) : null,
              // The backend saves it to the target profile only (a jump host's proxy password: its own dialog)
              canSave: hop === "target" && !!base.profileId,
              save: saveProxySecret,
            }, owner);
            if (!a) return null;
            proxySecret = a.secret;
            saveProxySecret = a.save;
            break;
          }
          // Unsaved quick connection: falls back to password when the agent rejects; the tab request switches to password too (reconnect/save)
          const agentFallback: boolean =
            res.status === "authFailed" && hop === "target" && base.auth === "agent" && !base.profileId && !interactive;
          if (agentFallback) {
            base.auth = "password";
            delete kinds[""];
          } else if (res.status === "needSecret") kinds[keyOf(hop)] = res.kind;
          // A rejected key or agent, or a rejection after 2FA: typing a secret again cannot help, changing the profile can
          else if (
            auth(hop) === "agent" ||
            (kind(hop) === "passphrase" && res.message !== "err.ssh.badPassphrase") ||
            (interactive && auth(hop) !== "password")
          ) {
            const tab = app.tabs.find((t) => t.id === owner);
            if (tab) tab.lastError = errorText(res.message);
            const profile = app.profiles.find((p) => p.id === (hop === "target" ? base.profileId : jumpId));
            toast(
              tr("session.labeledError", { label: label(hop), error: errorText(res.message) }),
              "error",
              undefined,
              profile && { label: tr("profile.editTitle"), run: () => openEditor({ profile }) },
            );
            return null;
          }
          interactive = false;
          const a: SecretAnswer | null = await ask<SecretAnswer>({
            type: "secret",
            kind: kind(hop),
            hop,
            target: label(hop),
            error: res.status === "authFailed" && !agentFallback ? errorText(res.message) : null,
            // The contract has no field to save the jump host password: it is saved from that profile's own dialog
            canSave: hop === "target" && !!base.profileId,
            save: hop === "target" && saveSecret,
          }, owner);
          if (!a) return null;
          if (hop === "jump") jumpSecrets = { ...jumpSecrets, [jumpId]: a.secret };
          else {
            secret = a.secret;
            saveSecret = a.save;
          }
        }
      }
    }
  } catch (e) {
    const tab = app.tabs.find((t) => t.id === owner);
    if (tab) tab.lastError = errorText(e);
    toast(tr("session.labeledError", { label: target, error: errorText(e) }), "error");
    return null;
  } finally {
    secret = null;
    jumpSecrets = {};
    proxySecret = null;
  }
}
