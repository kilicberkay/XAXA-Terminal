import { tick } from "svelte";
import { ask as askDialog, save } from "@tauri-apps/plugin-dialog";
import { notifyDisconnect } from "./notify";
import {
  api,
  type ConnectRequest,
  type ConnectResult,
  type FtpClosedEvent,
  type FtpConnectRequest,
  type HostKeyInfo,
  type Hop,
  type InteractivePrompt,
  type Profile,
  type ProfileColor,
  type ShellInfo,
  type Snippet,
  type SshClosedEvent,
  type TermExitEvent,
} from "./api";
import { cdLine, OSC7_HOOK, unsafeForTerminal } from "./shell";
import { fillSnippet, LEGACY_SNIPPETS_KEY, mergeSnippets, parseSnippets, snippetVars } from "./snippets";
import { t as tr } from "./i18n.svelte";
import { errorText, toast } from "./toast.svelte";
import { settings } from "./settings.svelte";
import { dropConnTransfers, holdTransfers, pauseConnTransfers, rebindConnTransfers } from "./transfers.svelte";

export type TabKind = "local" | "ssh" | "sftp" | "ftp" | "telnet" | "forwards" | "serial";
export type Status = "connecting" | "connected" | "closed";

export interface Pane {
  id: string;
  /** Artınca bölme aynı terminalde (geçmiş korunarak) yeni kabuk açar */
  key: number;
  termId: string | null;
  exited: boolean;
  exitCode: number | null;
  /** Çoklu komuta katılıyor mu */
  joined: boolean;
  /** Kabuğun OSC 7 ile bildirdiği klasör (yalnızca SSH); henüz gelmediyse null */
  cwd: string | null;
  /** Çıktı dosyaya kaydediliyor mu */
  logging: boolean;
  /** Artınca bölmede arama çubuğu açılır/odaklanır */
  searchSeq: number;
  /** Bölmenin kendi kaynağı; yoksa sekmenin kaynağı (sekme kabuğu, sekme bağlantısı, seri port) */
  source?: PaneSource | null;
  /** Bölme için SSH bağlantısı kuruluyor: kabuk bağlantı bitince açılır */
  connecting?: boolean;
}

/** Aynı ızgarada farklı kaynaklar: herhangi bir sekmede yerel kabuk veya başka bir sunucu */
export type PaneSource =
  | { kind: "local"; shell: string | null; title: string }
  | { kind: "ssh"; connId: string; profileId: string; title: string };

/** Bölmede açılacak şey (kullanıcının seçimi); bağlanınca PaneSource olur */
export type LaunchTarget = { kind: "local"; shell: ShellInfo | null } | { kind: "ssh"; profile: Profile };

/** Otomatik yeniden bağlanma durumu */
export interface Reconnect {
  attempt: number;
  /** Sonraki denemenin zamanı (ms); null: deneme sürüyor veya ağ bekleniyor */
  at: number | null;
  offline: boolean;
}

export interface Tab {
  id: string;
  kind: TabKind;
  title: string;
  /** yerel kabuk yolu (null: varsayılan) */
  shell: string | null;
  /** ssh/sftp için yeniden bağlanma isteği; secret her zaman null */
  req: ConnectRequest | null;
  connId: string | null;
  connecting: boolean;
  panes: Pane[];
  layout: Layout;
  focusedPane: string;
  sidePanel: boolean;
  /** Dosya paneli terminalin klasörünü izlesin mi */
  follow: boolean;
  /** Hızlı bağlantı için "Bu oturumu kaydet" önerisi gösterilsin mi */
  offerSave: boolean;
  reconnect: Reconnect | null;
  /** Arka plan sekmesinde terminal zili çaldı mı */
  bell?: boolean;
  /** Seri port sekmesi: aygıt yolu ve hız */
  serial?: { port: string; baud: number } | null;
  /** Telnet sekmesi: hedef sunucu ve port */
  telnet?: { host: string; port: number } | null;
  /** FTP/FTPS/FTPES yeniden bağlanma isteği; secret her zaman null */
  ftpReq?: FtpConnectRequest | null;
  /** Geçici olarak tek başına gösterilen bölme (Ctrl+Shift+Z) */
  zoomed?: string | null;
  /** Sütun ve satır oranları (grid fr); yoksa eşit */
  sizes?: { cols: number[]; rows: number[] } | null;
  /** Dosya yöneticisinin son klasörleri: yeniden bağlanınca paneller buraya döner */
  fmPaths?: { local?: string; remote?: string };
  /** Kullanıcı yeniden adlandırdı: başlık oturumla birlikte saklanır */
  renamed?: boolean;
}

/** Bölme ızgarası. main: ilk bölme soldaki sütunun tamamını kaplar, diğerleri sağda alt alta (cols = 2) */
export interface Layout {
  cols: number;
  rows: number;
  main?: boolean;
}

export interface Connection {
  label: string;
  profileId: string | null;
  status: Status;
}

const RECENT_KEY = "xaxa.recent";

/** localStorage dolu/kısıtlıysa hata akışı (sekme açma, kaydetme zamanlayıcısı) bozmasın: değer yalnızca saklanmaz */
function readStore(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeStore(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // depolama dolu veya kısıtlı
  }
}
const FOLLOW_KEY = "xaxa.follow";
const MAX_PANES = 9;
/** Tek sırada (yan yana ya da alt alta) en fazla bölme; fazlası ızgaraya geçer */
const MAX_LINE = 4;

export const capacity = (l: Layout): number => (l.main ? l.rows + 1 : l.cols * l.rows);

/** Düzen seçicideki hazır düzenler */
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

/** Dışarıdan (oturum kaydı) gelen düzeni doğrular */
function validLayout(v: unknown): Layout | null {
  if (!v || typeof v !== "object") return null;
  const { cols, rows, main } = v as Record<string, unknown>;
  const ok = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= MAX_LINE;
  if (!ok(cols) || !ok(rows) || (main !== undefined && typeof main !== "boolean")) return null;
  const l: Layout = main ? { cols, rows, main } : { cols, rows };
  if (main && (cols !== 2 || rows < 2)) return null;
  return capacity(l) <= MAX_PANES ? l : null;
}

/** Izgara dolunca bölme sayısına göre seçilen düzen */
const gridFor = (n: number): Layout =>
  n <= 3 ? { cols: 2, rows: 2, main: true } : n <= 4 ? { cols: 2, rows: 2 } : n <= 6 ? { cols: 3, rows: 2 } : { cols: 3, rows: 3 };

/** Bölme kapanınca boş kalan son satır/sütun atılır */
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

/** loading: durum bekleniyor; setup: kasa yok (ilk kurulum); locked/unlocked */
export type VaultMode = "loading" | "setup" | "locked" | "unlocked";

export const app = $state({
  vault: "loading" as VaultMode,
  /** vaultStatus alınamadıysa hata metni (kilit ekranında gösterilir) */
  vaultError: null as string | null,
  /** Kasaya taşınacak eski şifresiz profiller var */
  legacyProfiles: false,
  profiles: [] as Profile[],
  snippets: [] as Snippet[],
  shells: [] as ShellInfo[],
  /** Oluşturulma sırası: DOM taşınmasın diye içerik bu sırayla çizilir */
  tabs: [] as Tab[],
  /** Sekme çubuğundaki görünen sıra (id) */
  order: [] as string[],
  activeId: null as string | null,
  connections: {} as Record<string, Connection>,
  multiExec: false,
  sidebarOpen: true,
  settingsOpen: false,
  /** Profil düzenleyici: profile null ise yeni oturum (draft ile ön doldurulabilir) */
  // tabId: diyaloğu açan sekme; sekme kapanınca diyalog da kapanır (SVE-02)
  editor: null as {
    profile: Profile | null;
    draft?: Partial<Profile>;
    onSaved?: (p: Profile) => void;
    tabId?: string;
  } | null,
  recent: loadRecent(),
  /** Artınca etkin sekmenin odaklı terminali klavye odağını geri alır (ör. sekme kapatılınca) */
  focusSeq: 0,
  /** Sekme çubuğunda yeniden adlandırma alanı açılacak sekme (komut paleti) */
  renameId: null as string | null,
});

/** Bölmelerin terminal işlemleri (komut paleti için); TerminalPane kaydeder */
export const paneActions = new Map<string, { clear(): void; reset(): void }>();

let seq = 0;
const uid = () => String(++seq);

// ---- Kasa ----

let focusBeforeLock: Element | null = null;
let vaultGen = 0;

// ---- Bu cihazda hatırla (OS anahtarlığı) ----

const REMEMBER_KEY = "xaxa.vaultRemembered";
/** Arayüz durumu; anahtarın kendisi yalnızca OS anahtarlığında */
export const remember = $state({
  on: readStore(REMEMBER_KEY) === "1",
  /** Bu oturumda kasa kilitlendiyse anahtarlıkla açma kapalı: ana parola gerekir (backend de reddeder) */
  lockedInSession: false,
});

function setRememberFlag(on: boolean): void {
  remember.on = on;
  writeStore(REMEMBER_KEY, on ? "1" : null);
}

/** Açık kasanın anahtarını anahtarlığa yazar/siler; hata çağırana fırlatılır */
export async function setRemember(on: boolean): Promise<void> {
  await api.vaultRemember(on);
  setRememberFlag(on);
}

/** Anahtarlıkla açmayı dener; anahtar yok/geçersizse işaret kalkar. Başarıda true. */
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

export async function initVault(): Promise<void> {
  app.vaultError = null;
  try {
    const s = await api.vaultStatus();
    app.legacyProfiles = s.legacyProfiles;
    if (!s.exists) app.vault = "setup";
    else if (!s.unlocked) {
      app.vault = "locked";
      // Yalnızca uygulama açılışında otomatik: elle/otomatik kilitlemeden sonra kullanıcı düğmeyle açar
      if (remember.on && !remember.lockedInSession) await unlockRemembered();
    } else await vaultOpened();
  } catch (e) {
    app.vaultError = errorText(e);
  }
}

/** Kasa açıldı (kurulum veya kilit açma): kasadaki veriler yeniden okunur */
export async function vaultOpened(): Promise<void> {
  const gen = vaultGen;
  app.vault = "unlocked";
  app.legacyProfiles = false;
  holdTransfers(false);
  // Kullanıcı kilitlemeden önceki yerine döner (ör. terminal)
  const el = focusBeforeLock;
  focusBeforeLock = null;
  if (el instanceof HTMLElement) void tick().then(() => el.isConnected && el.focus());
  const [profilesOk] = await Promise.all([loadProfiles(), loadSnippets()]);
  if (gen !== vaultGen || app.vault !== "unlocked") return;
  if (profilesOk) void restoreSession();
}

export function lockVault(): void {
  if (app.vault !== "unlocked") return;
  api.vaultLock().then(
    () => vaultLocked(),
    (e) => toast(tr("session.lockFailed", { error: errorText(e) }), "error"),
  );
}

/** vault-locked olayı veya elle kilitleme sonrası */
export function vaultLocked(): void {
  if (app.vault !== "unlocked") return;
  vaultGen++;
  focusBeforeLock = document.activeElement;
  app.vault = "locked";
  holdTransfers(true);
  remember.lockedInSession = true;
  // Kasa içeriği kilitliyken arayüz belleğinde de kalmasın; açılınca yeniden yüklenir
  app.profiles = [];
  app.snippets = [];
  app.editor = null;
  app.settingsOpen = false;
  // Açık/sıradaki bağlantı soruları iptal: kilit ekranının üst katmanında açılıp bilgi göstermesinler
  const pending = [...(prompt.current ? [prompt.current] : []), ...promptQueue.splice(0)];
  prompt.current = null;
  for (const p of pending) p.resolve(null);
}

/** Kasayı ve içindekileri siler; hata çağırana fırlatılır. Açık oturumlar sürer. */
export async function resetVault(): Promise<void> {
  await api.vaultReset();
  setRememberFlag(false);
  vaultGen++;
  app.profiles = [];
  app.snippets = [];
  app.recent = [];
  writeStore(RECENT_KEY, null);
  app.settingsOpen = false;
  app.editor = null;
  app.legacyProfiles = false;
  app.vault = "setup";
}

// ---- Kayıtlı komutlar ----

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
  // Tek seferlik taşıma: eski sürümün localStorage kaydı kasaya eklenip silinir
  const legacy = readStore(LEGACY_SNIPPETS_KEY);
  if (legacy !== null && (await saveSnippets(mergeSnippets(app.snippets, parseSnippets(legacy)))))
    writeStore(LEGACY_SNIPPETS_KEY, null);
}

export async function saveSnippets(next: Snippet[]): Promise<boolean> {
  const gen = vaultGen;
  try {
    await api.snippetsSet(next);
    if (gen !== vaultGen) return false;
    app.snippets = next;
    return true;
  } catch (e) {
    if (gen !== vaultGen) return false;
    toast(tr("session.snippetsSaveFailed", { error: errorText(e) }), "error");
    return false;
  }
}

// ---- Profiller ve kabuklar ----

export async function loadProfiles(): Promise<boolean> {
  const gen = vaultGen;
  try {
    const profiles = await api.profilesList();
    if (gen !== vaultGen) return false;
    app.profiles = profiles;
    return true;
  } catch (e) {
    if (gen !== vaultGen) return false;
    app.profiles = [];
    toast(tr("session.profilesLoadFailed", { error: errorText(e) }), "error");
    return false;
  }
}

/** Geri yükleme kabuk listesini bekler: varsayılan kabuk ve WSL adları boş listeyle çözülmesin */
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

export function forgetRecent(id: string): void {
  app.recent = app.recent.filter((x) => x !== id);
  writeStore(RECENT_KEY, JSON.stringify(app.recent));
}

// ---- Sekmeler ----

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

const hasTerminal = (kind: TabKind): boolean =>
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
    ...init,
  });
  const tab = app.tabs[app.tabs.length - 1]; // reaktif proxy
  app.order.push(tab.id);
  app.activeId = tab.id;
  return tab;
}

export const activeTab = (): Tab | undefined => app.tabs.find((t) => t.id === app.activeId);

/** Kabuk verilmezse ayardaki varsayılan; o da yoksa (veya artık bulunmuyorsa) null: arka ucun ilk kabuğu */
const resolveShell = (shell: ShellInfo | null): ShellInfo | null =>
  shell ?? app.shells.find((x) => x.id === settings.defaultShell) ?? null;

export function openLocal(shell: ShellInfo | null): void {
  const s = resolveShell(shell);
  addTab({ kind: "local", title: s?.name ?? tr("session.localTitle"), shell: s?.id ?? null });
}

/** Seri port terminali (aygıt tek sekmede açılabilir; ikinci açılış arka uçta hata verir) */
export function openSerial(port: string, baud: number): void {
  addTab({ kind: "serial", title: `${port.split(/[\\/]/).pop() || port} @ ${baud}`, serial: { port, baud } });
}

export function openForwards(): void {
  const t = app.tabs.find((t) => t.kind === "forwards");
  if (t) app.activeId = t.id;
  else addTab({ kind: "forwards", title: tr("session.forwardsTitle") });
}

const DEFAULT_PROFILE_PORT = { ssh: 22, ftp: 21, ftpes: 21, ftps: 990, telnet: 23 };

export function profileTarget(profile: Pick<Profile, "protocol" | "username" | "host" | "port">): string {
  const { host, port, protocol, username } = profile;
  const defaultPort = DEFAULT_PROFILE_PORT[protocol ?? "ssh"] ?? 22;
  const bracketed = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const address = port === defaultPort ? host : `${bracketed}:${port}`;
  return username ? `${username}@${address}` : address;
}

const profileReq = (p: Profile): ConnectRequest => ({
  host: p.host,
  port: p.port,
  username: p.username,
  auth: p.auth,
  keyPath: p.keyPath,
  profileId: p.id,
  secret: null,
  saveSecret: false,
  jumpProfileId: p.jumpProfileId,
  jumpSecret: null,
  ...(p.forwardAgent ? { forwardAgent: true } : {}),
  ...(p.keepaliveSecs != null ? { keepaliveSecs: p.keepaliveSecs } : {}),
  ...(p.compression ? { compression: true } : {}),
  ...(p.certPath ? { certPath: p.certPath } : {}),
  ...(p.proxy ? { proxy: p.proxy } : {}),
});

/** Profilin açık bağlantısı (varsa); SFTP sekmeleri ve bölmeler yeniden kimlik doğrulamadan kullanır */
const liveConn = (profileId: string): string | null =>
  Object.entries(app.connections).find(([, c]) => c.profileId === profileId && c.status === "connected")?.[0] ?? null;

/** Bağlantı denemesi bitince çözülür (oturum geri yüklemede sıralı bağlanmak için) */
export function openProfile(p: Profile, kind: "ssh" | "sftp" = "ssh"): Promise<void> {
  touchRecent(p.id);
  const proto = p.protocol ?? "ssh";
  if (proto === "ftp" || proto === "ftps" || proto === "ftpes") {
    const ftpReq: FtpConnectRequest = {
      host: p.host,
      port: p.port,
      protocol: proto,
      username: p.username,
      profileId: p.id,
      secret: null,
      saveSecret: false,
    };
    return connectFtpTab(addTab({ kind: "ftp", title: p.name, ftpReq }));
  }
  if (proto === "telnet") {
    addTab({ kind: "telnet", title: p.name, telnet: { host: p.host, port: p.port } });
    return Promise.resolve();
  }
  const req = profileReq(p);
  const title = kind === "sftp" ? `SFTP: ${p.name}` : p.name;
  // SFTP aynı profilin açık bağlantısını kullanır (yeniden kimlik doğrulama gerekmez)
  const live = kind === "sftp" ? liveConn(p.id) : null;
  if (live) addTab({ kind, title, req, connId: live });
  else return connectTab(addTab({ kind, title, req }));
  return Promise.resolve();
}

interface QuickTarget {
  username: string | null;
  host: string;
  port: number;
  /** Port açıkça yazıldı mı (kayıtlı profil eşlemesinde kullanılır) */
  portGiven: boolean;
  keyPath: string | null;
}

/** `[user@]host[:port]` ya da `ssh [-p port] [-i anahtar] [-l user] [user@]host` */
function parseQuickConnect(raw: string): QuickTarget | null {
  let s = raw.trim();
  if (!s) return null;
  let flagPort: number | null = null;
  let keyPath: string | null = null;
  let flagUser: string | null = null;
  if (/^ssh(\s|$)/i.test(s)) {
    const tokens = s.slice(3).trim().split(/\s+/).filter(Boolean);
    const rest: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const flag = /^-([pil])(.*)$/.exec(tokens[i]);
      if (!flag) {
        if (tokens[i].startsWith("-")) return null; // desteklenmeyen seçenek
        rest.push(tokens[i]);
        continue;
      }
      const value = flag[2] || tokens[++i];
      if (!value) return null;
      if (flag[1] === "p") {
        if (!/^\d{1,5}$/.test(value)) return null;
        flagPort = Number(value);
      } else if (flag[1] === "i") keyPath = value;
      else flagUser = value;
    }
    if (rest.length !== 1) return null;
    s = rest[0];
  }
  const m = /^(?:([^@\s]+)@)?(\[[^\]\s]+\]|[^:\s@[\]]+)(?::(\d{1,5}))?$/.exec(s);
  if (!m) return null;
  if (flagPort !== null && m[3]) return null;
  if (flagUser !== null && m[1]) return null;
  const port = flagPort ?? (m[3] ? Number(m[3]) : 22);
  if (port < 1 || port > 65535) return null;
  const host = m[2].replace(/^\[|\]$/g, "");
  return { username: m[1] ?? flagUser, host, port, portGiven: flagPort !== null || !!m[3], keyPath };
}

/**
 * Hızlı bağlantı: girdi kayıtlı bir profil adıysa o profil açılır. Kullanıcı adı yoksa aynı sunucunun
 * kayıtlı SSH profili açılır; o da yoksa kullanıcı adını girmek için taslak profil düzenleyicisi açılır.
 * Kimlik doğrulama: `-i` verilmişse anahtar, yoksa önce SSH agent, reddedilirse parola. Biçim hatalıysa false.
 */
export function quickConnect(text: string): boolean {
  const named = app.profiles.find((p) => p.name === text.trim());
  if (named) {
    void openProfile(named, "ssh");
    return true;
  }
  const parsed = parseQuickConnect(text);
  if (!parsed) return false;
  const { username, host, port, portGiven, keyPath } = parsed;
  if (!username) {
    const h = host.toLowerCase();
    const saved = app.profiles.find(
      (p) => (!p.protocol || p.protocol === "ssh") && p.host.toLowerCase() === h && (!portGiven || p.port === port),
    );
    if (saved) void openProfile(saved, "ssh");
    else app.editor = { profile: null, draft: { name: host, host, port, ...(keyPath ? { auth: "key", keyPath } : {}) } };
    return true;
  }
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
    jumpSecret: null,
  };
  void connectTab(addTab({ kind: "ssh", title: `${username}@${host}`, req, offerSave: true }));
  return true;
}

/** Hızlı bağlantı sekmesini kaydetme diyaloğu; kaydedilince sekme ve bağlantı yeni profile bağlanır */
export function saveTabAsProfile(tab: Tab): void {
  if (!tab.req) return;
  const { host, port, username, auth, keyPath } = tab.req;
  app.editor = {
    profile: null,
    tabId: tab.id,
    draft: { name: tab.title, host, port, username, auth, keyPath },
    onSaved: (p) => {
      tab.offerSave = false;
      tab.req = profileReq(p); // yeniden bağlanma kayıtlı profili kullanır
      tab.title = p.name;
      const c = tab.connId ? app.connections[tab.connId] : undefined;
      if (c) Object.assign(c, { profileId: p.id, label: p.name });
      touchRecent(p.id);
    },
  };
}

const livePane = (p: Pane): boolean => !!p.termId && !p.exited;

/** Canlı sekme kapatma onayı ayarı açıksa ve en az bir canlı terminal/SSH varsa kullanıcıdan onay ister */
export function confirmCloseTabs(tabs: Tab[]): Promise<boolean> {
  return confirmLive(
    tabs.some((t) => t.panes.some(livePane) || (t.kind === "ssh" && tabStatus(t) === "connected")),
  );
}

async function confirmLive(hasLive: boolean): Promise<boolean> {
  if (!settings.confirmCloseTab || !hasLive) return true;
  try {
    return await askDialog(tr("tabs.confirmCloseBody"), {
      title: tr("tabs.confirmCloseTitle"),
      kind: "warning",
    });
  } catch {
    return true;
  }
}

export function closeTab(id: string): void {
  const i = app.tabs.findIndex((t) => t.id === id);
  if (i < 0) return;
  app.focusSeq++;
  const [tab] = app.tabs.splice(i, 1);
  const o = app.order.indexOf(id);
  if (o >= 0) app.order.splice(o, 1);
  if (app.activeId === id) app.activeId = app.order[Math.min(Math.max(0, o), app.order.length - 1)] ?? null;
  if (tab.reconnect) cancelReconnect(tab);
  dismissPrompts(tab.id);
  if (app.editor?.tabId === id) app.editor = null;
  if (tab.kind === "ftp") {
    if (tab.connId) {
      const connId = tab.connId;
      delete app.connections[connId];
      dropConnTransfers(connId);
      api.ftpDisconnect(connId).catch(() => {});
    }
    return;
  }
  for (const c of new Set([tab.connId, ...tab.panes.map(paneConn)])) if (c) releaseConn(c);
}

export function closeOtherTabs(id: string): void {
  for (const other of app.order.filter((x) => x !== id)) closeTab(other);
}

/** Sıradaki (soldan sağa dillerde sağdaki) sekmeleri kapatır */
export function closeTabsAfter(id: string): void {
  const i = app.order.indexOf(id);
  if (i >= 0) for (const other of app.order.slice(i + 1)) closeTab(other);
}

export function closeAllTabs(): void {
  for (const id of [...app.order]) closeTab(id);
}

export function renameTab(id: string, title: string): void {
  const clean = title.trim();
  if (!clean) return;
  const t = app.tabs.find((x) => x.id === id);
  if (t) Object.assign(t, { title: clean, renamed: true });
}

export function setTabBell(tab: Tab, on: boolean): void {
  tab.bell = on;
}

/** Aynı kabuğu ya da aynı sunucuyu yeni sekmede açar (kayıtlı profil varsa profilden) */
export function duplicateTab(tab: Tab): void {
  if (tab.kind === "local") return void addTab({ kind: "local", title: tab.title, shell: tab.shell });
  if (tab.kind === "telnet" && tab.telnet)
    return void addTab({ kind: "telnet", title: tab.title, telnet: { ...tab.telnet } });
  if (tab.kind === "ftp" && tab.ftpReq) {
    const p = tab.ftpReq.profileId ? app.profiles.find((x) => x.id === tab.ftpReq?.profileId) : undefined;
    if (p) void openProfile(p, "ssh");
    else void connectFtpTab(addTab({ kind: "ftp", title: tab.title, ftpReq: { ...tab.ftpReq } }));
    return;
  }
  if ((tab.kind !== "ssh" && tab.kind !== "sftp") || !tab.req) return;
  const p = tab.req.profileId ? app.profiles.find((x) => x.id === tab.req?.profileId) : undefined;
  if (p) void openProfile(p, tab.kind);
  else void connectTab(addTab({ kind: tab.kind, title: tab.title, req: { ...tab.req }, offerSave: tab.offerSave }));
}

export function cycleTab(dir: 1 | -1): void {
  const n = app.order.length;
  if (!n) return;
  const i = app.activeId ? app.order.indexOf(app.activeId) : -1;
  // Etkin sekme yoksa ileri ilk, geri son sekmeye gider.
  app.activeId = app.order[i < 0 ? (dir > 0 ? 0 : n - 1) : (i + dir + n) % n];
}

export function moveTab(from: number, to: number): void {
  if (from < 0 || from >= app.order.length || to < 0 || to >= app.order.length) return;
  const [id] = app.order.splice(from, 1);
  app.order.splice(to, 0, id);
}

export function tabStatus(tab: Tab): Status | null {
  if (tab.kind === "forwards") return null;
  if (tab.kind === "local" || tab.kind === "serial" || tab.kind === "telnet")
    return tab.panes.every((p) => p.exited) ? "closed" : "connected";
  if (tab.connecting) return "connecting";
  return tab.connId && app.connections[tab.connId]?.status === "connected" ? "connected" : "closed";
}

// ---- Bölmeler ----

/** Sekmenin kaynağını kullanan yeni bölme için SSH sekmesinin bağlı olması gerekir; kendi kaynağı olan bölme için gerekmez */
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
  return tab.panes[at]; // reaktif proxy
};

/** Düzene sığmayan bölmeler gizlenir ama kapatılmaz (kabuklar çalışır); sıra korunur, büyük düzen onları geri getirir */
export const visibleCount = (tab: Tab): number => Math.min(tab.panes.length, capacity(tab.layout));
export const hiddenPanes = (tab: Tab): Pane[] => tab.panes.slice(capacity(tab.layout));

/**
 * Yeni bölme açar: ızgarada boş hücre varsa oraya, yoksa istenen yönde büyür; o yönde yer yoksa daha büyük ızgaraya geçer.
 * Gizli bölmeler varken yeni bölme ilk yeni hücreye yerleşir (gizlilerin arkasına düşmez).
 */
export function splitPane(tab: Tab, orientation?: "row" | "col", init: Partial<Pane> = {}): Pane | undefined {
  if (tab.kind !== "local" && tab.kind !== "ssh") return;
  const n = tab.panes.length;
  if (n >= MAX_PANES) return void toast(tr("session.maxPanes", { max: MAX_PANES }));
  if (!canSplit(tab, !!init.source || !!init.connecting)) return;
  const l = tab.layout;
  const at = Math.min(n, capacity(l));
  if (n >= capacity(l)) {
    const dir = orientation ?? (l.cols === 1 && l.rows > 1 ? "col" : "row");
    if (dir === "row" && l.rows === 1 && l.cols < MAX_LINE) tab.layout = { cols: l.cols + 1, rows: 1 };
    else if (dir === "col" && l.cols === 1 && l.rows < MAX_LINE) tab.layout = { cols: 1, rows: l.rows + 1 };
    else tab.layout = gridFor(n + 1);
    tab.sizes = null;
  }
  const p = addPane(tab, at, init);
  tab.focusedPane = p.id;
  tab.zoomed = null;
  return p;
}

/**
 * Hazır düzene geçer: önce gizli bölmeler geri gelir, kalan boş hücrelere yeni bölme açılır.
 * Küçük düzende fazla bölmeler gizlenir, kapatılmaz. Odaklı bölme her zaman görünür kalır;
 * cell verilirse o hücreye taşınır.
 */
export function setLayout(tab: Tab, layout: Layout, cell?: number): void {
  const cap = capacity(layout);
  if (tab.panes.length < cap && !canSplit(tab)) return;
  tab.layout = { ...layout };
  tab.sizes = null;
  tab.zoomed = null;
  while (tab.panes.length < cap) addPane(tab);
  const from = tab.panes.findIndex((p) => p.id === tab.focusedPane);
  const to = cell ?? Math.min(from, cap - 1);
  if (from >= 0 && to >= 0 && to < cap && to !== from) {
    const [p] = tab.panes.splice(from, 1);
    tab.panes.splice(to, 0, p);
  }
}

/** Gizli bölmeyi odaklı bölmenin hücresine getirir; odaklı bölme onun yerine gizlenir */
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
}

/** Gizli bölmeleri onay alarak kapatır (içlerindeki süreçler sonlanır) */
export async function closeHiddenPanes(tab: Tab): Promise<void> {
  const count = hiddenPanes(tab).length;
  if (!count) return;
  const ok = await ask<boolean>({
    type: "confirm",
    title: tr("terminal.closeHiddenTitle"),
    body: tr("terminal.closeHiddenBody", { count }),
    action: tr("terminal.closeHiddenAction"),
  });
  if (!ok || !app.tabs.includes(tab)) return;
  // Diyalog açıkken düzen değişmiş olabilir: güncel gizlileri kapat
  const keep = tab.panes.slice(0, capacity(tab.layout));
  const dropped = tab.panes.slice(keep.length).map(paneConn);
  tab.panes = keep;
  for (const c of new Set(dropped)) if (c) releaseConn(c);
  if (!keep.some((p) => p.id === tab.focusedPane)) tab.focusedPane = keep[0].id;
  if (tab.zoomed && !keep.some((p) => p.id === tab.zoomed)) tab.zoomed = null;
}

/** Ayar açıksa canlı bölmeyi (son bölmede sekmeyi) kapatmadan önce onay ister */
export async function requestClosePane(tab: Tab, paneId: string): Promise<void> {
  const pane = tab.panes.find((p) => p.id === paneId);
  if (!pane) return;
  const ok = tab.panes.length <= 1 ? await confirmCloseTabs([tab]) : await confirmLive(livePane(pane));
  // Onay beklerken sekme veya bölme kapanmış olabilir
  if (ok && app.tabs.includes(tab) && tab.panes.includes(pane)) closePane(tab, paneId);
}

export function closePane(tab: Tab, paneId: string): void {
  if (tab.panes.length <= 1) return closeTab(tab.id);
  app.focusSeq++;
  const conn = paneConn(tab.panes.find((p) => p.id === paneId));
  tab.panes = tab.panes.filter((p) => p.id !== paneId);
  if (conn) releaseConn(conn);
  if (tab.focusedPane === paneId) tab.focusedPane = tab.panes[0].id;
  if (tab.zoomed === paneId) tab.zoomed = null;
  // Gizli bölme varsa sıradaki görünür olur; düzen yalnız hücreler boşalınca küçülür
  const next = shrink(tab.layout, tab.panes.length);
  if (tab.panes.length < capacity(tab.layout) && !sameLayout(next, tab.layout)) {
    tab.layout = next;
    tab.sizes = null;
  }
}

/** Odaklı bölmeyi geçici olarak tüm alana büyütür / geri alır */
export function toggleZoom(tab: Tab): void {
  if (tab.panes.length < 2 && !tab.zoomed) return;
  tab.zoomed = tab.zoomed ? null : tab.focusedPane;
}

export const resetPaneSizes = (tab: Tab): void => {
  tab.sizes = null;
};

/** Sütun ya da satır oranları (kayıtlı değilse eşit) */
export function trackSizes(tab: Tab, axis: "cols" | "rows"): number[] {
  const n = tab.layout[axis];
  const s = tab.sizes?.[axis];
  return s?.length === n ? s : Array(n).fill(1 / n);
}

/** Bölme çizgisi sürüklenince iki komşu sütunun/satırın oranı değişir; her biri en az %10 kalır */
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

// Bileşenler prop'ları doğrudan değiştirmesin diye durum değişiklikleri burada
export const focusPane = (tab: Tab, pane: Pane): void => {
  tab.focusedPane = pane.id;
};
/** vertical: ızgarada bir satır yukarı/aşağı (sütun sayısı kadar atlar); ana bölmeli düzende sıra sırayla gezilir */
export function focusAdjacentPane(tab: Tab, delta: number, vertical = false): void {
  if (tab.zoomed) return;
  const n = visibleCount(tab);
  if (n <= 1) return;
  const step = vertical && !tab.layout.main ? delta * tab.layout.cols : delta;
  const i = tab.panes.findIndex((p) => p.id === tab.focusedPane);
  const next = i < 0 ? 0 : (((i + step) % n) + n) % n;
  tab.focusedPane = tab.panes[next].id;
}
const earlyTermExits = new Map<string, number | null>();

export const setPaneTerm = (pane: Pane, termId: string): void => {
  pane.termId = termId;
  if (earlyTermExits.has(termId)) {
    const code = earlyTermExits.get(termId) ?? null;
    earlyTermExits.delete(termId);
    stopSessionLog(pane);
    markExited(pane, code);
  }
};
export const setJoined = (pane: Pane, joined: boolean): void => {
  pane.joined = joined;
};
export const toggleSidePanel = (tab: Tab): void => {
  tab.sidePanel = !tab.sidePanel;
};
export const dismissSaveOffer = (tab: Tab): void => {
  tab.offerSave = false;
};
export const setPaneCwd = (pane: Pane, cwd: string): void => {
  pane.cwd = cwd;
};
export function toggleFollow(tab: Tab): void {
  tab.follow = !tab.follow;
  writeStore(FOLLOW_KEY, tab.follow ? "1" : "0"); // yeni sekmeler son seçimi kullanır
}

export const focusedPane = (tab: Tab): Pane | undefined => tab.panes.find((p) => p.id === tab.focusedPane);

/** Kabuğa OSC 7 kancasını kurar (yalnızca kullanıcı isteğiyle) */
export function enableCwdReport(tab: Tab): void {
  const p = focusedPane(tab);
  if (p?.termId) api.termWrite(p.termId, OSC7_HOOK).catch((e) => toast(errorText(e), "error"));
}

/** Dosya panelindeki klasöre odaklı bölmede geçer (çoklu komut açık olsa da yalnızca odaklı bölme) */
export function cdFocusedPane(tab: Tab, path: string): void {
  const p = focusedPane(tab);
  if (!p?.termId || p.cwd === path) return; // terminal zaten orada: takip döngüsü olmasın
  if (unsafeForTerminal(path)) return toast(tr("session.unsafeFolder"), "error");
  api.termWrite(p.termId, cdLine(path)).catch((e) => toast(errorText(e), "error"));
}

export function markExited(p: Pane, code: number | null): void {
  p.termId = null;
  p.exited = true;
  p.exitCode = code;
}

function resetPane(p: Pane): void {
  // Kayıt eski kabuk kapatılırken durdurulur (TerminalPane)
  p.logging = false;
  p.termId = null;
  p.cwd = null;
  p.exited = false;
  p.exitCode = null;
  p.key++;
}

/** Sonlanan bölmeyi yeniden başlatır; SSH bağlantısı kopmuşsa önce yeniden bağlanır */
export function restartPane(tab: Tab, pane: Pane): void {
  const src = pane.source;
  if (src?.kind === "ssh") {
    if (app.connections[src.connId]?.status === "connected") return resetPane(pane);
    // Bu bağlantıyı bir sekme zaten yeniden bağlamaya çalışıyorsa çift bağlantı açma; sekmenin beklemesini uyandır.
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

// ---- Bölme kaynakları ----

/** Bölmenin kendi SSH bağlantısı (sekmenin bağlantısını kullanıyorsa null) */
const paneConn = (p: Pane | undefined): string | null => (p?.source?.kind === "ssh" ? p.source.connId : null);

/** Bölmede çalışan bağlantı: kendi kaynağı, yoksa SSH sekmesinin bağlantısı; yerel/seri bölmede null */
export function paneConnId(tab: Tab, pane: Pane): string | null {
  if (pane.source) return paneConn(pane);
  return tab.kind === "ssh" ? tab.connId : null;
}

const inflightProfiles = new Map<string, Promise<string | null>>();

/** Profil için açık bağlantıyı kullanır, yoksa bağlanır (eşzamanlı çağrılar tekilleştirilir); iptal veya hatada null */
async function connectProfile(p: Profile): Promise<string | null> {
  touchRecent(p.id);
  const live = liveConn(p.id);
  if (live) return live;
  const pending = inflightProfiles.get(p.id);
  if (pending) return pending;
  const run = (async () => {
    try {
      const connId = await connectSsh(profileReq(p), p.name);
      return connId && registerSsh(connId, p.name, p.id) ? connId : null;
    } finally {
      inflightProfiles.delete(p.id);
    }
  })();
  inflightProfiles.set(p.id, run);
  return run;
}

function setSource(pane: Pane, source: PaneSource): void {
  const old = paneConn(pane);
  pane.source = source;
  resetPane(pane); // eski kabuk kapanır, yenisi açılır
  const next = paneConn(pane);
  if (old && old !== next) {
    if (next && source.kind === "ssh" && app.connections[old]?.profileId === source.profileId) {
      // Aynı profile yeniden bağlanıldı: eski bağlantıyı paylaşan diğer bölmeleri ve aktarımları koru.
      for (const t of app.tabs)
        for (const p of t.panes)
          if (p !== pane && p.source?.kind === "ssh" && p.source.connId === old) {
            p.source.connId = next;
            resetPane(p);
          }
      rebindConnTransfers(old, next);
    }
    releaseConn(old);
  }
}

const localSource = (shell: ShellInfo | null): PaneSource => {
  const s = resolveShell(shell);
  return { kind: "local", shell: s?.id ?? null, title: s?.name ?? tr("session.localTitle") };
};

const paneConnectSeq = new WeakMap<Pane, number>();
/** Profil bağlantısını bekleyen bölme sayısı: bekleyen varken iptal edilen bölme paylaşılan bağlantıyı kapatmasın */
const profileWaiters = new Map<string, number>();

/** Bekleyen başka bölme yoksa bağlantıyı bırakır (o bölme bağlantıyı henüz kendine bağlamamış olabilir) */
function releaseUnclaimed(profileId: string, connId: string | null): void {
  if (connId && !profileWaiters.has(profileId)) releaseConn(connId);
}

/**
 * Bölmede başka bir kaynak açar: mevcut süreç kapanır, seçilen kabuk/sunucu başlar.
 * Bağlantı iptal edilir veya kurulamazsa bölme olduğu gibi kalır; henüz hiç açılmamışsa sekmenin kaynağıyla açılır.
 */
export async function openInPane(tab: Tab, pane: Pane, target: LaunchTarget): Promise<boolean> {
  const seq = (paneConnectSeq.get(pane) ?? 0) + 1;
  paneConnectSeq.set(pane, seq);
  if (target.kind === "local") {
    pane.connecting = false;
    setSource(pane, localSource(target.shell));
    return true;
  }
  const p = target.profile;
  pane.connecting = true;
  profileWaiters.set(p.id, (profileWaiters.get(p.id) ?? 0) + 1);
  let connId: string | null;
  try {
    connId = await connectProfile(p);
  } finally {
    const n = (profileWaiters.get(p.id) ?? 1) - 1;
    if (n > 0) profileWaiters.set(p.id, n);
    else profileWaiters.delete(p.id);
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

/** Yeni bölmede (boş hücre veya bölme) seçilen kaynağı açar; SSH bağlantısı kurulamazsa bölme kapanır */
export async function launchInNewPane(tab: Tab, target: LaunchTarget): Promise<void> {
  if (target.kind === "local") {
    splitPane(tab, undefined, { source: localSource(target.shell) });
    return;
  }
  const pane = splitPane(tab, undefined, { connecting: true });
  if (!pane) return;
  const ok = await openInPane(tab, pane, target);
  if (!ok && app.tabs.some((t) => t.id === tab.id && t.panes.some((x) => x.id === pane.id)) && !pane.termId)
    closePane(tab, pane.id);
}

// ---- Çoklu komut ----

const allPanes = (): Pane[] => app.tabs.flatMap((t) => t.panes);
/** Gizli bölmeler çoklu komuta katılmaz: görünmeyen terminale farkında olmadan komut gitmesin */
const visiblePanes = (): Pane[] =>
  app.tabs.flatMap((t) => t.panes.slice(0, capacity(t.layout)).filter((p) => !t.zoomed || p.id === t.zoomed));

export function setMultiExec(on: boolean): void {
  app.multiExec = on;
  if (on) {
    const active = activeTab();
    for (const t of app.tabs) {
      const isActive = t === active;
      for (const p of t.panes) p.joined = isActive;
    }
  }
}

export const joinedCount = (): number => visiblePanes().filter((p) => p.joined && p.termId).length;

function writeAll(targets: Pane[], data: string): void {
  for (const p of targets) {
    // Yazma hatası genelde terminalin az önce kapandığı anlamına gelir; arayüzü term-exit olayı günceller
    if (p.termId && !p.connecting) api.termWrite(p.termId, data).catch(() => {});
  }
}

export function sendInput(pane: Pane, data: string, broadcast = true): void {
  const members = broadcast && app.multiExec && pane.joined ? visiblePanes().filter((p) => p.joined) : [];
  writeAll(members.includes(pane) ? members : [pane], data);
}

/** Kayıtlı komutu etkin terminale (çoklu komut açıksa katılan tüm bölmelere) gönderir */
export async function runSnippet(command: string, execute: boolean, name = ""): Promise<void> {
  const tab = activeTab();
  const pane = tab && focusedPane(tab);
  if (!pane?.termId) return toast(tr("session.openTerminalFirst"));
  // {{değişken}} içeren komutta değerler önce sorulur
  const vars = snippetVars(command);
  if (vars.length) {
    const values = await ask<Record<string, string>>({ type: "vars", name, vars });
    if (!values) return;
    command = fillSnippet(command, values);
  }
  // Diyalog açıkken sekme veya odak değişmiş olabilir: güncel odaklı bölmeyi yeniden al
  const targetTab = activeTab();
  const targetPane = targetTab && focusedPane(targetTab);
  if (!targetPane?.termId) return toast(tr("session.openTerminalFirst"));
  // Gruptan çıkarılmış odaklı bölmeden çalıştırılan komut diğer sunuculara gitmesin
  sendInput(targetPane, command.replace(/\r?\n/g, "\r") + (execute ? "\r" : ""));
}

// ---- Profil ekleri: renk, başlangıç komutu, kayıtlı tüneller ----

export const COLOR_CLASS: Record<ProfileColor, string> = {
  red: "bg-red-500",
  amber: "bg-amber-500",
  green: "bg-green-500",
  blue: "bg-blue-500",
  purple: "bg-purple-500",
};

export const tabProfile = (tab: Tab): Profile | undefined => {
  const pid = tab.req?.profileId ?? tab.ftpReq?.profileId;
  return pid ? app.profiles.find((p) => p.id === pid) : undefined;
};

/** Başlangıç komutunun çalıştığı bağlantılar: bölme açmak komutu (ör. tmux attach) tekrar çalıştırmasın */
const startupDone = new Set<string>();

/** Bağlantıda açılan ilk SSH kabuğunda profilin başlangıç komutunu bir kez çalıştırır (yeniden bağlanınca yine) */
export function runStartupCommand(tab: Tab, termId: string): void {
  const cmd = tabProfile(tab)?.startupCommand?.trim();
  if (!cmd || !tab.connId || startupDone.has(tab.connId)) return;
  startupDone.add(tab.connId);
  api.termWrite(termId, cmd.replace(/\r?\n/g, "\r") + "\r").catch(() => {});
}

/** Profildeki kayıtlı tünelleri yeni bağlantıda başlatır (bağlantı kapanınca arka uç hepsini durdurur) */
function startSavedTunnels(tab: Tab, connId: string): void {
  if (tab.kind !== "ssh") return;
  for (const spec of tabProfile(tab)?.tunnels ?? [])
    api.forwardStart(connId, spec).catch((e) =>
      toast(tr("session.tunnelFailed", { port: spec.bindPort, error: errorText(e) }), "error"),
    );
}

export async function toggleFavorite(p: Profile): Promise<void> {
  const { hasSecret: _, hasTotp: __, ...rest } = p;
  try {
    await api.profileSave({ ...rest, favorite: !p.favorite });
    await loadProfiles();
  } catch (e) {
    toast(errorText(e), "error");
  }
}

// ---- Bağlantılar ----

export const liveConnections = (): { connId: string; label: string }[] =>
  Object.entries(app.connections)
    .filter(([connId, c]) => c.status === "connected" && !app.tabs.some((t) => t.kind === "ftp" && t.connId === connId))
    .map(([connId, c]) => ({ connId, label: c.label }));

/** Bağlantıyı kullanan sekme veya bölme kalmadıysa kapatır */
function releaseConn(connId: string): void {
  if (app.tabs.some((t) => t.connId === connId || t.panes.some((p) => paneConn(p) === connId))) return;
  const c = app.connections[connId];
  delete app.connections[connId];
  startupDone.delete(connId);
  dropConnTransfers(connId);
  if (c?.status !== "closed") api.sshDisconnect(connId).catch((e) => toast(errorText(e), "error"));
}

/** Sekmenin bağlantısını kurar (ilk bağlantı veya yeniden bağlanma) */
export async function connectTab(tab: Tab): Promise<void> {
  if (!tab.req || tab.connecting) return;
  const peers = tab.connId ? app.tabs.filter((peer) => peer.connId === tab.connId) : [tab];
  if (peers.some((peer) => peer.connecting)) return;
  for (const peer of peers) if (peer.reconnect) cancelReconnect(peer);
  tab.connecting = true;
  const connId = await connectSsh(tab.req, tab.title, tab.id);
  tab.connecting = false;
  if (!app.tabs.some((t) => t.id === tab.id)) {
    // Bağlanırken sekme kapatıldı
    if (connId) api.sshDisconnect(connId).catch(() => {});
    return;
  }
  if (!connId || !attachConn(tab, connId, tab.req.profileId)) {
    if (!tab.connId) closeTab(tab.id); // hiç bağlanmamış sekme kalmasın
  }
}

export function handleFtpClosed({ connId, reason }: FtpClosedEvent): void {
  if (!app.tabs.some((tab) => tab.kind === "ftp" && tab.connId === connId)) return;
  const connection = app.connections[connId];
  if (connection?.status !== "connected") return;
  connection.status = "closed";
  toast(tr("session.labeledError", { label: connection.label, error: errorText(reason) }), "error");
}

/** FTP / FTPS / FTPES bağlantısını kurar (ilk bağlantı veya yeniden bağlanma) */
export async function connectFtpTab(tab: Tab): Promise<void> {
  if (!tab.ftpReq || tab.connecting) return;
  tab.connecting = true;
  const base = tab.ftpReq;
  let secret: string | null = base.secret ?? null;
  let saveSecret = base.saveSecret;
  let acceptInvalidCerts = base.acceptInvalidCerts ?? false;
  let askedSecret = false;
  let connId: string | null = null;
  try {
    for (;;) {
      try {
        connId = await api.ftpConnect({ ...base, secret, saveSecret, acceptInvalidCerts });
        if (saveSecret) void loadProfiles();
        break;
      } catch (e) {
        const raw = typeof e === "string" ? e : String(e);
        if (raw.includes("err.ftp.tls") && !acceptInvalidCerts) {
          const ok = await ask<boolean>(
            {
              type: "confirm",
              title: tr("connect.tlsCertTitle"),
              body: tr("connect.tlsCertBody", { host: base.host }),
              action: tr("connect.tlsCertAccept"),
            },
            tab.id,
          );
          if (!ok) {
            connId = null;
            break;
          }
          acceptInvalidCerts = true;
          continue;
        }
        if (raw.includes("err.ftp.auth")) {
          const profile = base.profileId ? app.profiles.find((p) => p.id === base.profileId) : undefined;
          const showErr = askedSecret || !!profile?.hasSecret;
          const a = await ask<SecretAnswer>(
            {
              type: "secret",
              kind: "password",
              hop: "target",
              target: tab.title,
              error: showErr ? errorText(e) : null,
              canSave: !!base.profileId,
            },
            tab.id,
          );
          if (!a) {
            connId = null;
            break;
          }
          askedSecret = true;
          secret = a.secret;
          saveSecret = a.save;
          continue;
        }
        toast(tr("session.labeledError", { label: tab.title, error: errorText(e) }), "error");
        connId = null;
        break;
      }
    }
  } finally {
    secret = null;
    tab.connecting = false;
  }
  if (!app.tabs.some((t) => t.id === tab.id)) {
    if (connId) api.ftpDisconnect(connId).catch(() => {});
    return;
  }
  if (!connId) {
    if (!tab.connId) closeTab(tab.id);
    return;
  }
  const old = tab.connId;
  tab.ftpReq = { ...base, secret: null, saveSecret: false, acceptInvalidCerts };
  tab.connId = connId;
  app.connections[connId] = { label: tab.title, profileId: base.profileId, status: "connected" };
  if (old && old !== connId) {
    delete app.connections[old];
    dropConnTransfers(old);
    api.ftpDisconnect(old).catch(() => {});
  }
}

// Olay, bağlantıyı döndüren IPC yanıtından önce gelebilir.
const earlySshClosures = new Set<string>();

function registerSsh(connId: string, label: string, profileId: string | null): boolean {
  if (earlySshClosures.delete(connId)) return false;
  app.connections[connId] = { label, profileId, status: "connected" };
  return true;
}

/** Yeni bağlantıyı sekmeye bağlar: kabuklar yeniden açılır, dosya paneli (connId anahtarlı) yenilenir */
function attachConn(tab: Tab, connId: string, profileId: string | null): boolean {
  if (!registerSsh(connId, tab.title, profileId)) return false;
  const old = tab.connId;
  tab.connId = connId;
  for (const p of tab.panes) if (!p.source) resetPane(p);
  // Bu bağlantıyı paylaşan sekmeler (ör. aynı profilin SFTP sekmesi) ve kendi kaynağı olarak kullanan bölmeler de yeni bağlantıya geçer
  for (const t of app.tabs) {
    if (old && t !== tab && t.connId === old) t.connId = connId;
    for (const p of t.panes)
      if (old && p.source?.kind === "ssh" && p.source.connId === old) {
        p.source.connId = connId;
        resetPane(p);
      }
  }
  if (old) {
    rebindConnTransfers(old, connId);
    releaseConn(old);
  }
  startSavedTunnels(tab, connId);
  return true;
}

export function handleTermExit(e: TermExitEvent): void {
  const p = allPanes().find((p) => p.termId === e.termId);
  if (!p) {
    // Hemen kapanan kabuklarda term-exit olayı invoke yanıtından önce gelebilir; setPaneTerm yakalasın.
    earlyTermExits.set(e.termId, e.code);
    setTimeout(() => earlyTermExits.delete(e.termId), 30_000);
    return;
  }
  stopSessionLog(p);
  markExited(p, e.code);
}

/** Yeniden bağlanan bölme bağlantıları → beklemeyi erken bitiren işlev (restartPane "şimdi dene" için) */
const paneReconnecting = new Map<string, () => void>();

/**
 * ms bekler; online verilirse ağ gelince de biter. Dinleyici her turda kaldırılır: bölme kapanınca
 * en geç ms sonra döngü biter, sızan dinleyici kalmaz.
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

async function autoReconnectPaneConn(oldConnId: string, profileId: string): Promise<void> {
  if (paneReconnecting.has(oldConnId)) return;
  // İstek şimdi alınır: kasa beklerken kilitlenirse app.profiles boşalır
  const profile = app.profiles.find((p) => p.id === profileId);
  if (!profile) return;
  const req = profileReq(profile);
  paneReconnecting.set(oldConnId, () => {});
  try {
    const stillUsed = () => allPanes().some((p) => p.source?.kind === "ssh" && p.source.connId === oldConnId);
    for (const sec of BACKOFF_SEC) {
      await paneWait(oldConnId, sec * 1000);
      if (!stillUsed()) return;
      // Ağ yokken veya kasa kilitliyken deneme hakkı harcanmaz
      while (stillUsed() && (!navigator.onLine || app.vault === "locked")) await paneWait(oldConnId, 5000, true);
      if (!stillUsed()) return;
      const res = await connectQuiet(req);
      if (!stillUsed()) {
        if (typeof res === "object") api.sshDisconnect(res.connId).catch(() => {});
        return;
      }
      if (typeof res === "object") {
        if (!registerSsh(res.connId, profile.name, profile.id)) continue;
        for (const p of allPanes()) {
          if (p.source?.kind === "ssh" && p.source.connId === oldConnId) {
            p.source.connId = res.connId;
            resetPane(p);
          }
        }
        rebindConnTransfers(oldConnId, res.connId);
        releaseConn(oldConnId);
        return;
      }
      if (res === "user") break;
    }
  } finally {
    paneReconnecting.delete(oldConnId);
  }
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
  // Geçici kopmada aktarım kuyruğu ve .part dosyaları korunur; sekme kapanınca (releaseConn) silinir.
  pauseConnTransfers(e.connId);
  const lostMsg = e.reason
    ? tr("session.connectionLostReason", { label: c.label, reason: errorText(e.reason) })
    : tr("session.connectionLost", { label: c.label });
  toast(lostMsg, "error");
  notifyDisconnect(c.label, lostMsg);
  // reason null: kullanıcı kapattı; kendi kapattıklarımız (releaseConn) zaten connections'tan silinmiş olur
  if (e.reason === null || !settings.autoReconnect) return;
  // Bağlantıyı tek sekme yeniden kurar (SSH öncelikli, yoksa SFTP); attachConn paylaşan sekmeleri de taşır
  const owner =
    app.tabs.find((t) => t.kind === "ssh" && t.connId === e.connId) ??
    app.tabs.find((t) => t.kind === "sftp" && t.connId === e.connId);
  if (owner) {
    const connecting = app.tabs.some((tab) => tab.connId === e.connId && tab.connecting);
    if (!owner.reconnect && !connecting) void autoReconnect(owner);
  } else if (c.profileId) {
    const usedByPane = allPanes().some((p) => p.source?.kind === "ssh" && p.source.connId === e.connId);
    if (usedByPane) void autoReconnectPaneConn(e.connId, c.profileId);
  }
}

// ---- Otomatik yeniden bağlanma ----

const BACKOFF_SEC = [2, 5, 10, 20, 30, 30];
export const RECONNECT_TRIES = BACKOFF_SEC.length;
/** Bekleyen yeniden bağlanma beklemesini hemen bitirir (Şimdi dene / İptal / sekme kapandı) */
const wakers = new Map<string, () => void>();

/** ms süre veya ms=null ise ağın geri gelmesini bekler; wakers ile erken uyandırılabilir */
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
  tab.reconnect = null;
  wakers.get(tab.id)?.();
}

/** Diyalogsuz bağlanma: kasadaki bilgilerle olmuyorsa (soru, host anahtarı, kimlik hatası) "user", ağ/sunucu hatasında "retry" */
async function connectQuiet(req: ConnectRequest): Promise<{ connId: string } | "user" | "retry"> {
  try {
    const res = await api.sshConnect({ ...req, secret: null, saveSecret: false, jumpSecret: null });
    if (res.status === "connected") return { connId: res.connId };
    if (res.status === "needInteractive") api.sshAuthCancel(res.pendingId).catch(() => {});
    return "user";
  } catch {
    return "retry";
  }
}

async function autoReconnect(tab: Tab): Promise<void> {
  const req = tab.req;
  if (!req) return;
  tab.reconnect = { attempt: 0, at: null, offline: false };
  const r = tab.reconnect; // reaktif proxy: kimliği iptal/yeni döngü ayrımı için
  // İptal veya sekme kapatma tab.reconnect'i null yapar
  const alive = () => tab.reconnect === r && app.tabs.some((t) => t.id === tab.id);
  for (const [i, sec] of BACKOFF_SEC.entries()) {
    Object.assign(r, { attempt: i + 1, at: Date.now() + sec * 1000 });
    await pause(tab, sec * 1000);
    // Kasa kilitliyken bağlantı reddedilir: deneme hakkı harcanmadan açılması beklenir
    while (alive() && (!navigator.onLine || app.vault === "locked")) {
      Object.assign(r, { at: null, offline: !navigator.onLine });
      await pause(tab, navigator.onLine ? 2000 : null);
    }
    if (!alive()) return;
    Object.assign(r, { at: null, offline: false });
    tab.connecting = true;
    const res = await connectQuiet(req);
    tab.connecting = false;
    if (!alive()) {
      if (typeof res === "object") api.sshDisconnect(res.connId).catch(() => {});
      return;
    }
    if (typeof res === "object" && attachConn(tab, res.connId, req.profileId)) {
      tab.reconnect = null;
      return;
    }
    if (res === "user") break;
  }
  // Denemeler bitti veya kullanıcı girdisi gerekiyor: normal "Bağlantı koptu / Yeniden bağlan" görünür
  if (alive()) tab.reconnect = null;
}

// ---- Oturum kaydı ----

function logFileName(title: string): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `${title.replace(/[\\/:*?"<>|\s]+/g, "_")}-${stamp}.log`;
}

/** plain: ANSI renk/kontrol dizileri ayıklanır */
export async function startSessionLog(tab: Tab, pane: Pane, plain: boolean): Promise<void> {
  const termId = pane.termId;
  if (!termId) return toast(tr("session.terminalNotOpen"));
  const active = () => pane.termId === termId && tab.panes.includes(pane) && app.tabs.includes(tab);
  try {
    const path = await save({
      title: tr("session.saveLogTitle"),
      defaultPath: logFileName(tab.title),
      filters: [{ name: tr("session.logFileFilter"), extensions: ["log", "txt"] }],
    });
    if (!path || !active()) return;
    await api.sessionLogStart(termId, path, plain);
    if (active()) pane.logging = true;
    else void api.sessionLogStop(termId).catch((e) => toast(errorText(e), "error"));
  } catch (e) {
    toast(tr("session.logStartFailed", { error: errorText(e) }), "error");
  }
}

export function stopSessionLog(pane: Pane): void {
  if (!pane.logging) return;
  pane.logging = false;
  if (pane.termId) api.sessionLogStop(pane.termId).catch((e) => toast(errorText(e), "error"));
}

/** Arka uç yazamadığı kaydı kendisi bıraktı (session-log-error) */
export function sessionLogFailed(pane: Pane, message: string): void {
  pane.logging = false;
  toast(errorText(message), "error");
}

export function openSearch(pane: Pane): void {
  pane.searchSeq++;
}

// ---- Sekmeleri geri yükleme ----

const SESSION_KEY = "xaxa.session";

/** Yalnızca profil kimliği ve yerel kabuk yolu saklanır: host, kullanıcı adı veya gizli bilgi yok */
interface SavedTab {
  kind: TabKind;
  shell: string | null;
  /** Seri port: aygıt yolu ve hız (gizli bilgi değil) */
  serial?: { port: string; baud: number } | null;
  /** Telnet: sunucu ve port */
  telnet?: { host: string; port: number } | null;
  profileId: string | null;
  panes: number;
  layout: Layout;
  /** Eski kayıtlar: düzen yerine yalnızca yön */
  orientation?: unknown;
  sidePanel: boolean;
  /** Bölme oranları (yalnızca kullanıcı boyutlandırdıysa saklanır) */
  sizes?: { cols: number[]; rows: number[] };
  /** Yakınlaştırılmış bölme indeksi */
  zoomed?: number;
  /** Kendi kaynağı olan bölmeler (sırayla; null: sekmenin kaynağı). Yalnızca kabuk kimliği ve profil kimliği saklanır */
  sources?: (SavedSource | null)[];
  /** Kullanıcının verdiği sekme adı (yalnızca yeniden adlandırıldıysa) */
  title?: string;
}
type SavedSource = { kind: "local"; shell: string | null } | { kind: "ssh"; profileId: string };

const savedSource = (p: Pane): SavedSource | null =>
  p.source?.kind === "local"
    ? { kind: "local", shell: p.source.shell }
    : p.source?.kind === "ssh"
      ? { kind: "ssh", profileId: p.source.profileId }
      : null;
interface SavedSession {
  tabs: SavedTab[];
  active: number;
}

/** Geri yükleme bitmeden kayıt yazılmaz (boş başlangıç listesi önceki oturumu ezmesin) */
const session = $state({ restored: false });
let restoreStarted = false;
/** Kilitle yarıda kalan geri yükleme bu kayıttan sürer (açılmış sekmeler yinelenmesin) */
let restoreNext = 0;

function snapshot(): SavedSession {
  const out: SavedSession = { tabs: [], active: -1 };
  for (const id of app.order) {
    const t = app.tabs.find((x) => x.id === id);
    if (!t) continue;
    const profileId = t.req?.profileId ?? t.ftpReq?.profileId ?? null;
    if ((t.kind === "ssh" || t.kind === "sftp" || t.kind === "ftp") && !profileId) continue; // hızlı bağlantı
    if (id === app.activeId) out.active = out.tabs.length;
    out.tabs.push({
      kind: t.kind,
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
    });
  }
  return out;
}

let pendingSave: string | null = null;
function flushSession(): void {
  if (pendingSave !== null) writeStore(SESSION_KEY, pendingSave);
  pendingSave = null;
}
addEventListener("beforeunload", flushSession);

$effect.root(() => {
  $effect(() => {
    const t = activeTab();
    if (t?.bell) t.bell = false;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => {
    clearTimeout(timer);
    if (!settings.restoreTabs) {
      pendingSave = null;
      writeStore(SESSION_KEY, null);
      return;
    }
    if (!session.restored) return;
    pendingSave = JSON.stringify(snapshot());
    timer = setTimeout(flushSession, 500);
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

let portsCache: Promise<string[]> | null = null;
/** Geri yükleme sırasında port listesi bir kez alınır */
function serialPorts(): Promise<string[]> {
  portsCache ??= api.serialPorts().catch(() => []);
  return portsCache;
}

/** Kayıttaki bölme kaynakları dışarıdan gelir: yalnızca bilinen biçimler; silinmiş profil sekmenin kaynağına düşer */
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
      pane.connecting = true; // sekmenin kabuğu açılmasın; bağlantı sonra kurulur
      sshLater.push([pane, profile]);
    }
  });
}

/** Kasa bu çalıştırmada ilk kez açıldığında son sekmeleri sırayla açar (bağlantı diyalogları tek tek gelir) */
async function restoreSession(): Promise<void> {
  if (restoreStarted) return;
  restoreStarted = true;
  let lockedMidRestore = false;
  try {
    await shellsLoaded;
    const saved = settings.restoreTabs ? loadSession() : null;
    if (!saved) return;
    let activeId: string | null = null;
    const sshLater: [Pane, Profile][] = [];
    for (const [i, s] of saved.tabs.entries()) {
      if (i < restoreNext) continue;
      if (app.vault !== "unlocked") {
        lockedMidRestore = true;
        return;
      }
      restoreNext = i + 1;
      if (!s || typeof s !== "object") continue;
      let pending: Promise<void> = Promise.resolve();
      if (s.kind === "local") {
        // Kayıtta kabuk kimliği; eski kayıtlarda yolu (çoğu kabukta ikisi aynı)
        const id = typeof s.shell === "string" && s.shell ? s.shell : null;
        const known = id ? app.shells.find((x) => x.id === id) ?? app.shells.find((x) => x.path === id && !x.args.length) : null;
        openLocal(id ? (known ?? { id, name: id.split(/[\\/]/).pop() || id, path: id, args: [] }) : null);
      } else if (s.kind === "forwards") {
        openForwards();
      } else if (s.kind === "serial") {
        const port = typeof s.serial?.port === "string" ? s.serial.port : "";
        const baud = Number(s.serial?.baud);
        // Aygıt takılı değilse sekme açılmaz (hata veren boş sekme kalmasın)
        if (!port || !Number.isInteger(baud) || baud <= 0 || !(await serialPorts()).includes(port)) continue;
        openSerial(port, baud);
      } else if (s.kind === "ssh" || s.kind === "sftp") {
        const p = app.profiles.find((x) => x.id === s.profileId);
        if (!p) continue; // profil silinmiş
        pending = openProfile(p, s.kind);
      } else if (s.kind === "ftp") {
        const p = app.profiles.find((x) => x.id === s.profileId);
        if (!p) continue;
        pending = openProfile(p, "ssh");
      } else if (s.kind === "telnet") {
        const host = typeof s.telnet?.host === "string" ? s.telnet.host.trim() : "";
        const port = Number(s.telnet?.port);
        if (!host || !Number.isInteger(port) || port < 1 || port > 65535) continue;
        addTab({ kind: "telnet", title: host, telnet: { host, port } });
      } else continue;
      const tab = activeTab();
      if (!tab) continue;
      if (tab.kind === "local" || tab.kind === "ssh") {
        let n = Math.min(MAX_PANES, Math.max(1, Math.trunc(Number(s.panes)) || 1));
        const valid = validLayout(s.layout);
        // Eski kayıtlarda düzen yerine yön (orientation) ve en fazla 4 bölme vardı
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
        restoreSources(tab, s.sources, sshLater);
      }
      if (typeof s.sidePanel === "boolean") tab.sidePanel = s.sidePanel;
      if (typeof s.title === "string") renameTab(tab.id, s.title.slice(0, 200));
      if (i === saved.active) activeId = tab.id;
      await pending;
      // Başka sunuculara bağlanan bölmeler sekmenin bağlantısından sonra, sırayla (diyaloglar üst üste binmesin)
      // Sekmenin bağlantısı iptal edildiyse sekme kapanmıştır: bölmeler için diyalog açılmasın
      for (const [pane, profile] of sshLater.splice(0)) {
        if (app.vault !== "unlocked") {
          // Kilitliyken bağlanılmaz: bölme sekmenin kaynağıyla açılır
          lockedMidRestore = true;
          pane.connecting = false;
          resetPane(pane);
        } else if (app.tabs.some((t) => t.id === tab.id)) await openInPane(tab, pane, { kind: "ssh", profile });
      }
      if (lockedMidRestore) return;
    }
    if (activeId && app.tabs.some((t) => t.id === activeId)) app.activeId = activeId;
  } finally {
    if (lockedMidRestore) {
      restoreStarted = false;
    } else {
      session.restored = true;
    }
  }
}

// ---- Bağlanma akışı ve diyaloglar ----

export type SecretKind = "password" | "passphrase";
export interface SecretAnswer {
  secret: string;
  save: boolean;
}
export type Prompt =
  | { type: "hostKeyUnknown"; info: HostKeyInfo }
  | { type: "hostKeyChanged"; info: HostKeyInfo; previous: string }
  | { type: "secret"; kind: SecretKind; hop: Hop; target: string; error: string | null; canSave: boolean }
  | {
      type: "interactive";
      hop: Hop;
      target: string;
      name: string;
      instructions: string;
      prompts: InteractivePrompt[];
    }
  | { type: "vars"; name: string; vars: string[] }
  /** Geri alınamaz bir işlem için genel onay (yanıt: true/false) */
  | { type: "confirm"; title: string; body: string; action: string };
/** owner: diyaloğu açan sekme; sekme kapanınca diyaloğu da iptal edilir */
type ActivePrompt = Prompt & { resolve: (v: unknown) => void; owner?: string };

class PromptState {
  // raw: kimlik karşılaştırması (answer) proxy yüzünden bozulmasın
  current = $state.raw<ActivePrompt | null>(null);
}
export const prompt = new PromptState();
const promptQueue: ActivePrompt[] = [];

function ask<T>(p: Prompt, owner?: string): Promise<T | null> {
  if (app.vault === "locked" || (owner !== undefined && !app.tabs.some((tab) => tab.id === owner))) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const item: ActivePrompt = { ...p, resolve: resolve as (v: unknown) => void, owner };
    if (prompt.current) promptQueue.push(item);
    else prompt.current = item;
  });
}

/** Yalnızca hâlâ açık olan isteği yanıtlar; eski diyaloğun geç gelen close olayı yenisini iptal etmez */
export function answer(p: ActivePrompt, value: unknown): void {
  if (prompt.current !== p) return;
  prompt.current = promptQueue.shift() ?? null;
  p.resolve(value);
}

/** Sekme kapanınca onun açık/sıradaki bağlantı diyalogları iptal (null) yanıtlanır */
function dismissPrompts(owner: string): void {
  for (let i = promptQueue.length - 1; i >= 0; i--)
    if (promptQueue[i].owner === owner) promptQueue.splice(i, 1)[0].resolve(null);
  if (prompt.current?.owner === owner) answer(prompt.current, null);
}

/** Host anahtarı, parola ve kimlik doğrulama adımlarını (atlama sunucusu dahil) diyaloglarla yürütür; iptal/hata → null */
export async function connectSsh(base: ConnectRequest, target: string, owner?: string): Promise<string | null> {
  const jump = base.jumpProfileId ? app.profiles.find((p) => p.id === base.jumpProfileId) : undefined;
  const labels: Record<Hop, string> = { jump: jump ? `${jump.username}@${jump.host}` : tr("session.jumpHost"), target };
  const auths: Record<Hop, ConnectRequest["auth"] | undefined> = { jump: jump?.auth, target: base.auth };
  const kinds: Record<Hop, SecretKind> = {
    jump: jump?.auth === "key" ? "passphrase" : "password",
    target: base.auth === "key" ? "passphrase" : "password",
  };
  // Aşama başına ayrı: hedefin parolası sorulurken atlama sunucusununki tekrar gönderilmeli
  let secret: string | null = null;
  let jumpSecret: string | null = null;
  let saveSecret = false;
  // needInteractive yanıtından dönen sonuç: yeni sshConnect yerine bu işlenir
  let next: ConnectResult | null = null;
  let interactive = false;
  try {
    for (;;) {
      const res: ConnectResult = next ?? (await api.sshConnect({ ...base, secret, saveSecret, jumpSecret }));
      next = null;
      switch (res.status) {
        case "connected":
          if (saveSecret) void loadProfiles(); // hasSecret güncellensin
          return res.connId;
        case "hostKeyUnknown":
          if (!(await ask<boolean>({ type: "hostKeyUnknown", info: res }, owner))) return null;
          await api.sshTrustHostKey(res.host, res.port, res.fingerprint, false);
          break;
        case "hostKeyChanged":
          if (!(await ask<boolean>({ type: "hostKeyChanged", info: res, previous: res.previousFingerprint }, owner)))
            return null;
          await api.sshTrustHostKey(res.host, res.port, res.fingerprint, true);
          break;
        case "needInteractive": {
          interactive = true;
          const { pendingId, hop, name, instructions, prompts } = res;
          const answers = await ask<string[]>({ type: "interactive", hop, target: labels[hop], name, instructions, prompts }, owner);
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
          // Kayıtsız hızlı bağlantı: agent reddedince parolaya düşülür; sekme isteği de parolaya geçer (yeniden bağlanma/kaydetme)
          const agentFallback: boolean =
            res.status === "authFailed" && hop === "target" && auths.target === "agent" && !base.profileId && !interactive;
          if (agentFallback) base.auth = auths.target = "password";
          else if (res.status === "needSecret") kinds[hop] = res.kind;
          // 2FA sonrası ret: anahtar/agent için yeniden sorulacak parola yok
          else if (auths[hop] === "agent" || (interactive && auths[hop] !== "password")) {
            toast(tr("session.labeledError", { label: labels[hop], error: errorText(res.message) }), "error");
            return null;
          }
          interactive = false;
          const a: SecretAnswer | null = await ask<SecretAnswer>({
            type: "secret",
            kind: kinds[hop],
            hop,
            target: labels[hop],
            error: res.status === "authFailed" && !agentFallback ? errorText(res.message) : null,
            // Sözleşmede atlama sunucusu parolasını kaydetme alanı yok: o profilin kendi diyaloğundan kaydedilir
            canSave: hop === "target" && !!base.profileId,
          }, owner);
          if (!a) return null;
          if (hop === "jump") jumpSecret = a.secret;
          else {
            secret = a.secret;
            saveSecret = a.save;
          }
        }
      }
    }
  } catch (e) {
    toast(tr("session.labeledError", { label: target, error: errorText(e) }), "error");
    return null;
  } finally {
    secret = jumpSecret = null;
  }
}
