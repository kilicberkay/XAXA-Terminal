import { tick } from "svelte";
import {
  api,
  type ConnectRequest,
  type HostKeyInfo,
  type Hop,
  type Profile,
  type ShellInfo,
  type Snippet,
  type SshClosedEvent,
  type TermExitEvent,
} from "./api";
import { cdLine, OSC7_HOOK, unsafeForTerminal } from "./shell";
import { LEGACY_SNIPPETS_KEY, mergeSnippets, parseSnippets } from "./snippets";
import { errorText, toast } from "./toast.svelte";

export type TabKind = "local" | "ssh" | "sftp" | "forwards";
export type Status = "connecting" | "connected" | "closed";

export interface Pane {
  id: string;
  /** Artınca bileşen yeniden kurulur ve yeni kabuk açılır */
  key: number;
  termId: string | null;
  exited: boolean;
  exitCode: number | null;
  /** Çoklu komuta katılıyor mu */
  joined: boolean;
  /** Kabuğun OSC 7 ile bildirdiği klasör (yalnızca SSH); henüz gelmediyse null */
  cwd: string | null;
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
  orientation: "row" | "col";
  focusedPane: string;
  sidePanel: boolean;
  /** Dosya paneli terminalin klasörünü izlesin mi */
  follow: boolean;
  /** Hızlı bağlantı için "Bu oturumu kaydet" önerisi gösterilsin mi */
  offerSave: boolean;
}

export interface Connection {
  label: string;
  profileId: string | null;
  status: Status;
}

const RECENT_KEY = "xaxa.recent";
const FOLLOW_KEY = "xaxa.follow";
const MAX_PANES = 4;

function loadRecent(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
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
  editor: null as { profile: Profile | null; draft?: Partial<Profile>; onSaved?: (p: Profile) => void } | null,
  recent: loadRecent(),
});

let seq = 0;
const uid = () => String(++seq);

// ---- Kasa ----

let focusBeforeLock: Element | null = null;

export async function initVault(): Promise<void> {
  app.vaultError = null;
  try {
    const s = await api.vaultStatus();
    app.legacyProfiles = s.legacyProfiles;
    if (!s.exists) app.vault = "setup";
    else if (!s.unlocked) app.vault = "locked";
    else await vaultOpened();
  } catch (e) {
    app.vaultError = errorText(e);
  }
}

/** Kasa açıldı (kurulum veya kilit açma): kasadaki veriler yeniden okunur */
export async function vaultOpened(): Promise<void> {
  app.vault = "unlocked";
  app.legacyProfiles = false;
  // Kullanıcı kilitlemeden önceki yerine döner (ör. terminal)
  const el = focusBeforeLock;
  focusBeforeLock = null;
  if (el instanceof HTMLElement) void tick().then(() => el.isConnected && el.focus());
  await Promise.all([loadProfiles(), loadSnippets()]);
}

export function lockVault(): void {
  if (app.vault !== "unlocked") return;
  api.vaultLock().then(
    () => vaultLocked(),
    (e) => toast(`Kasa kilitlenemedi: ${errorText(e)}`, "error"),
  );
}

/** vault-locked olayı veya elle kilitleme sonrası */
export function vaultLocked(): void {
  if (app.vault !== "unlocked") return;
  focusBeforeLock = document.activeElement;
  app.vault = "locked";
  // Kasa içeriği kilitliyken arayüz belleğinde de kalmasın; açılınca yeniden yüklenir
  app.profiles = [];
  app.snippets = [];
}

/** Kasayı ve içindekileri siler; hata çağırana fırlatılır. Açık oturumlar sürer. */
export async function resetVault(): Promise<void> {
  await api.vaultReset();
  app.profiles = [];
  app.snippets = [];
  app.recent = [];
  localStorage.removeItem(RECENT_KEY);
  app.settingsOpen = false;
  app.editor = null;
  app.legacyProfiles = false;
  app.vault = "setup";
}

// ---- Kayıtlı komutlar ----

export async function loadSnippets(): Promise<void> {
  try {
    app.snippets = await api.snippetsGet();
  } catch (e) {
    app.snippets = [];
    toast(`Komutlar yüklenemedi: ${errorText(e)}`, "error");
    return;
  }
  // Tek seferlik taşıma: eski sürümün localStorage kaydı kasaya eklenip silinir
  const legacy = localStorage.getItem(LEGACY_SNIPPETS_KEY);
  if (legacy !== null && (await saveSnippets(mergeSnippets(app.snippets, parseSnippets(legacy)))))
    localStorage.removeItem(LEGACY_SNIPPETS_KEY);
}

export async function saveSnippets(next: Snippet[]): Promise<boolean> {
  try {
    await api.snippetsSet(next);
    app.snippets = next;
    return true;
  } catch (e) {
    toast(`Komutlar kaydedilemedi: ${errorText(e)}`, "error");
    return false;
  }
}

// ---- Profiller ve kabuklar ----

export async function loadProfiles(): Promise<void> {
  try {
    app.profiles = await api.profilesList();
  } catch (e) {
    app.profiles = [];
    toast(`Oturumlar yüklenemedi: ${errorText(e)}`, "error");
  }
}

export async function loadShells(): Promise<void> {
  try {
    app.shells = await api.localShells();
  } catch (e) {
    app.shells = [];
    toast(`Yerel kabuklar alınamadı: ${errorText(e)}`, "error");
  }
}

function touchRecent(id: string): void {
  app.recent = [id, ...app.recent.filter((x) => x !== id)].slice(0, 8);
  localStorage.setItem(RECENT_KEY, JSON.stringify(app.recent));
}

export function forgetRecent(id: string): void {
  app.recent = app.recent.filter((x) => x !== id);
  localStorage.setItem(RECENT_KEY, JSON.stringify(app.recent));
}

// ---- Sekmeler ----

const newPane = (): Pane => ({ id: uid(), key: 0, termId: null, exited: false, exitCode: null, joined: true, cwd: null });

function addTab(init: Pick<Tab, "kind" | "title"> & Partial<Tab>): Tab {
  const panes = init.kind === "local" || init.kind === "ssh" ? [newPane()] : [];
  app.tabs.push({
    id: uid(),
    shell: null,
    req: null,
    connId: null,
    connecting: false,
    panes,
    orientation: "row",
    focusedPane: panes[0]?.id ?? "",
    sidePanel: true,
    follow: localStorage.getItem(FOLLOW_KEY) !== "0",
    offerSave: false,
    ...init,
  });
  const tab = app.tabs[app.tabs.length - 1]; // reaktif proxy
  app.order.push(tab.id);
  app.activeId = tab.id;
  return tab;
}

export const activeTab = (): Tab | undefined => app.tabs.find((t) => t.id === app.activeId);

export function openLocal(shell: ShellInfo | null): void {
  addTab({ kind: "local", title: shell?.name ?? "Yerel terminal", shell: shell?.path ?? null });
}

export function openForwards(): void {
  const t = app.tabs.find((t) => t.kind === "forwards");
  if (t) app.activeId = t.id;
  else addTab({ kind: "forwards", title: "Port yönlendirme" });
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
});

export function openProfile(p: Profile, kind: "ssh" | "sftp"): void {
  touchRecent(p.id);
  const req = profileReq(p);
  const title = kind === "sftp" ? `SFTP: ${p.name}` : p.name;
  // SFTP aynı profilin açık bağlantısını kullanır (yeniden kimlik doğrulama gerekmez)
  const live =
    kind === "sftp" &&
    Object.entries(app.connections).find(([, c]) => c.profileId === p.id && c.status === "connected");
  if (live) addTab({ kind, title, req, connId: live[0] });
  else void connectTab(addTab({ kind, title, req, connecting: true }));
}

/** `user@host[:port]` biçimini parola ile açar; biçim hatalıysa false */
export function quickConnect(text: string): boolean {
  const m = /^([^@\s]+)@(\[[^\]\s]+\]|[^:\s@]+)(?::(\d{1,5}))?$/.exec(text.trim());
  const port = m?.[3] ? Number(m[3]) : 22;
  if (!m || port < 1 || port > 65535) return false;
  const host = m[2].replace(/^\[|\]$/g, "");
  const req: ConnectRequest = {
    host,
    port,
    username: m[1],
    auth: "password",
    keyPath: null,
    profileId: null,
    secret: null,
    saveSecret: false,
    jumpProfileId: null,
    jumpSecret: null,
  };
  void connectTab(addTab({ kind: "ssh", title: `${m[1]}@${host}`, req, connecting: true, offerSave: true }));
  return true;
}

/** Hızlı bağlantı sekmesini kaydetme diyaloğu; kaydedilince sekme ve bağlantı yeni profile bağlanır */
export function saveTabAsProfile(tab: Tab): void {
  if (!tab.req) return;
  const { host, port, username, auth, keyPath } = tab.req;
  app.editor = {
    profile: null,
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

export function closeTab(id: string): void {
  const i = app.tabs.findIndex((t) => t.id === id);
  if (i < 0) return;
  const [tab] = app.tabs.splice(i, 1);
  const o = app.order.indexOf(id);
  app.order.splice(o, 1);
  if (app.activeId === id) app.activeId = app.order[Math.min(o, app.order.length - 1)] ?? null;
  if (tab.connId) releaseConn(tab.connId);
}

export function cycleTab(dir: 1 | -1): void {
  const n = app.order.length;
  if (!n) return;
  const i = app.activeId ? app.order.indexOf(app.activeId) : -1;
  app.activeId = app.order[(i + dir + n) % n];
}

export function moveTab(from: number, to: number): void {
  const [id] = app.order.splice(from, 1);
  app.order.splice(to, 0, id);
}

export function tabStatus(tab: Tab): Status | null {
  if (tab.kind === "forwards") return null;
  if (tab.kind === "local") return tab.panes.every((p) => p.exited) ? "closed" : "connected";
  if (tab.connecting) return "connecting";
  return tab.connId && app.connections[tab.connId]?.status === "connected" ? "connected" : "closed";
}

// ---- Bölmeler ----

export function splitPane(tab: Tab, orientation?: "row" | "col"): void {
  if (tab.kind !== "local" && tab.kind !== "ssh") return;
  if (tab.panes.length >= MAX_PANES) return toast(`En fazla ${MAX_PANES} bölme açılabilir`);
  if (tab.kind === "ssh" && tabStatus(tab) !== "connected") return toast("Bölmek için bağlantı açık olmalı");
  if (orientation) tab.orientation = orientation;
  const p = newPane();
  tab.panes.push(p);
  tab.focusedPane = p.id;
}

export function closePane(tab: Tab, paneId: string): void {
  if (tab.panes.length <= 1) return closeTab(tab.id);
  tab.panes = tab.panes.filter((p) => p.id !== paneId);
  if (tab.focusedPane === paneId) tab.focusedPane = tab.panes[0].id;
}

// Bileşenler prop'ları doğrudan değiştirmesin diye durum değişiklikleri burada
export const focusPane = (tab: Tab, pane: Pane): void => {
  tab.focusedPane = pane.id;
};
export const setPaneTerm = (pane: Pane, termId: string): void => {
  pane.termId = termId;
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
  localStorage.setItem(FOLLOW_KEY, tab.follow ? "1" : "0"); // yeni sekmeler son seçimi kullanır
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
  if (unsafeForTerminal(path)) return toast("Bu klasör adı terminale gönderilemez", "error");
  api.termWrite(p.termId, cdLine(path)).catch((e) => toast(errorText(e), "error"));
}

export function markExited(p: Pane, code: number | null): void {
  p.termId = null;
  p.exited = true;
  p.exitCode = code;
}

function resetPane(p: Pane): void {
  p.termId = null;
  p.cwd = null;
  p.exited = false;
  p.exitCode = null;
  p.key++;
}

/** Sonlanan bölmeyi yeniden başlatır; SSH bağlantısı kopmuşsa önce yeniden bağlanır */
export function restartPane(tab: Tab, pane: Pane): void {
  if (tab.kind === "ssh" && tabStatus(tab) !== "connected") void connectTab(tab);
  else resetPane(pane);
}

// ---- Çoklu komut ----

const allPanes = (): Pane[] => app.tabs.flatMap((t) => t.panes);

export function setMultiExec(on: boolean): void {
  app.multiExec = on;
  if (on) for (const p of allPanes()) p.joined = true;
}

export const joinedCount = (): number => allPanes().filter((p) => p.joined && p.termId).length;

function writeAll(targets: Pane[], data: string): void {
  for (const p of targets) {
    // Yazma hatası genelde terminalin az önce kapandığı anlamına gelir; arayüzü term-exit olayı günceller
    if (p.termId) api.termWrite(p.termId, data).catch(() => {});
  }
}

export function sendInput(pane: Pane, data: string): void {
  writeAll(app.multiExec && pane.joined ? allPanes().filter((p) => p.joined) : [pane], data);
}

/** Kayıtlı komutu etkin terminale (çoklu komut açıksa katılan tüm bölmelere) gönderir */
export function runSnippet(command: string, execute: boolean): void {
  const tab = activeTab();
  const pane = tab && focusedPane(tab);
  if (!pane?.termId) return toast("Önce bir terminal açın");
  const data = command.replace(/\r?\n/g, "\r") + (execute ? "\r" : "");
  writeAll(app.multiExec ? allPanes().filter((p) => p.joined) : [pane], data);
}

// ---- Bağlantılar ----

export const liveConnections = (): { connId: string; label: string }[] =>
  Object.entries(app.connections)
    .filter(([, c]) => c.status === "connected")
    .map(([connId, c]) => ({ connId, label: c.label }));

/** Bağlantıyı kullanan sekme kalmadıysa kapatır */
function releaseConn(connId: string): void {
  if (app.tabs.some((t) => t.connId === connId)) return;
  const c = app.connections[connId];
  delete app.connections[connId];
  if (c?.status !== "closed") api.sshDisconnect(connId).catch((e) => toast(errorText(e), "error"));
}

/** Sekmenin bağlantısını kurar (ilk bağlantı veya yeniden bağlanma) */
export async function connectTab(tab: Tab): Promise<void> {
  if (!tab.req) return;
  tab.connecting = true;
  const connId = await connectSsh(tab.req, tab.title);
  tab.connecting = false;
  if (!app.tabs.some((t) => t.id === tab.id)) {
    // Bağlanırken sekme kapatıldı
    if (connId) api.sshDisconnect(connId).catch(() => {});
    return;
  }
  if (!connId) {
    if (!tab.connId) closeTab(tab.id); // hiç bağlanmamış sekme kalmasın
    return;
  }
  app.connections[connId] = { label: tab.title, profileId: tab.req.profileId, status: "connected" };
  const old = tab.connId;
  tab.connId = connId;
  for (const p of tab.panes) resetPane(p);
  if (old) releaseConn(old);
}

export function handleTermExit(e: TermExitEvent): void {
  const p = allPanes().find((p) => p.termId === e.termId);
  if (p) markExited(p, e.code);
}

export function handleSshClosed(e: SshClosedEvent): void {
  const c = app.connections[e.connId];
  if (!c || c.status === "closed") return;
  c.status = "closed";
  toast(`${c.label}: bağlantı koptu${e.reason ? ` (${e.reason})` : ""}`, "error");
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
  | { type: "secret"; kind: SecretKind; hop: Hop; target: string; error: string | null; canSave: boolean };
type ActivePrompt = Prompt & { resolve: (v: unknown) => void };

class PromptState {
  // raw: kimlik karşılaştırması (answer) proxy yüzünden bozulmasın
  current = $state.raw<ActivePrompt | null>(null);
}
export const prompt = new PromptState();

function ask<T>(p: Prompt): Promise<T | null> {
  return new Promise((resolve) => {
    prompt.current = { ...p, resolve: resolve as (v: unknown) => void };
  });
}

/** Yalnızca hâlâ açık olan isteği yanıtlar; eski diyaloğun geç gelen close olayı yenisini iptal etmez */
export function answer(p: ActivePrompt, value: unknown): void {
  if (prompt.current !== p) return;
  prompt.current = null;
  p.resolve(value);
}

/** Host anahtarı, parola ve kimlik doğrulama adımlarını (atlama sunucusu dahil) diyaloglarla yürütür; iptal/hata → null */
export async function connectSsh(base: ConnectRequest, target: string): Promise<string | null> {
  const jump = base.jumpProfileId ? app.profiles.find((p) => p.id === base.jumpProfileId) : undefined;
  const labels: Record<Hop, string> = { jump: jump ? `${jump.username}@${jump.host}` : "atlama sunucusu", target };
  const auths: Record<Hop, ConnectRequest["auth"] | undefined> = { jump: jump?.auth, target: base.auth };
  const kinds: Record<Hop, SecretKind> = {
    jump: jump?.auth === "key" ? "passphrase" : "password",
    target: base.auth === "key" ? "passphrase" : "password",
  };
  // Aşama başına ayrı: hedefin parolası sorulurken atlama sunucusununki tekrar gönderilmeli
  let secret: string | null = null;
  let jumpSecret: string | null = null;
  let saveSecret = false;
  try {
    for (;;) {
      const res = await api.sshConnect({ ...base, secret, saveSecret, jumpSecret });
      switch (res.status) {
        case "connected":
          if (saveSecret) void loadProfiles(); // hasSecret güncellensin
          return res.connId;
        case "hostKeyUnknown":
          if (!(await ask<boolean>({ type: "hostKeyUnknown", info: res }))) return null;
          await api.sshTrustHostKey(res.host, res.port, res.fingerprint, false);
          break;
        case "hostKeyChanged":
          if (!(await ask<boolean>({ type: "hostKeyChanged", info: res, previous: res.previousFingerprint })))
            return null;
          await api.sshTrustHostKey(res.host, res.port, res.fingerprint, true);
          break;
        case "needSecret":
        case "authFailed": {
          const hop = res.hop;
          if (res.status === "needSecret") kinds[hop] = res.kind;
          else if (auths[hop] === "agent") {
            toast(`${labels[hop]}: ${res.message}`, "error");
            return null;
          }
          const a = await ask<SecretAnswer>({
            type: "secret",
            kind: kinds[hop],
            hop,
            target: labels[hop],
            error: res.status === "authFailed" ? res.message : null,
            // Sözleşmede atlama sunucusu parolasını kaydetme alanı yok: o profilin kendi diyaloğundan kaydedilir
            canSave: hop === "target" && !!base.profileId,
          });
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
    toast(`${target}: ${errorText(e)}`, "error");
    return null;
  } finally {
    secret = jumpSecret = null;
  }
}
