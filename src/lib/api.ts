// Rust backend ile IPC sözleşmesi. Komut adları ve alanlar src-tauri/src/*.rs ile birebir aynı olmalı.
// Rust tarafı serde `rename_all = "camelCase"` kullanır; Tauri komut argümanları da camelCase gönderilir.
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export type Protocol = "ssh" | "ftp" | "ftps" | "ftpes" | "telnet";
export type ProxyKind = "http" | "socks5";
export interface ProxyConfig {
  kind: ProxyKind;
  host: string;
  port: number;
  username?: string | null;
}
export type AuthMethod = "password" | "key" | "agent";
export type ProfileColor = "red" | "amber" | "green" | "blue" | "purple";
export const PROFILE_COLORS: ProfileColor[] = ["red", "amber", "green", "blue", "purple"];

export interface Profile {
  id: string;
  name: string;
  group: string | null;
  host: string;
  port: number;
  username: string;
  auth: AuthMethod;
  keyPath: string | null;
  /** Bu sunucuya bu profil üzerinden atlanarak bağlanılır (ProxyJump). Atlama profilinin kendisi atlama kullanamaz. */
  jumpProfileId: string | null;
  /** Ortam renk etiketi (red, amber, green, blue, purple) */
  color?: ProfileColor | null;
  /** Kenar çubuğunda favorilere sabitli */
  favorite?: boolean;
  /** Bağlanınca otomatik çalıştırılacak başlangıç komutu */
  startupCommand?: string | null;
  /** Kayıtlı tüneller: bağlanınca otomatik başlatılır */
  tunnels?: ForwardSpec[];
  /** SSH Agent Forwarding (-A): uzak sunucuda yerel SSH agent'ı kullan */
  forwardAgent?: boolean;
  /** SSH keepalive aralığı (saniye): null/undefined = 30s varsayılan, 0 = kapalı, 5–3600 */
  keepaliveSecs?: number | null;
  /** Bağlantı protokolü (varsayılan: ssh) */
  protocol?: Protocol;
  /** SSH sertifika yolu (-cert.pub) */
  certPath?: string | null;
  /** SSH bağlantısı için HTTP CONNECT / SOCKS5 proxy */
  proxy?: ProxyConfig | null;
  /** SSH sıkıştırma (-C) */
  compression?: boolean;
  /** Kasada parola/passphrase kayıtlı mı (değerin kendisi hiçbir zaman frontend'e gelmez) */
  hasSecret: boolean;
  /** Kasada TOTP (2FA) sırrı kayıtlı mı */
  hasTotp?: boolean;
}

/** id boşsa yeni profil oluşturulur */
export type ProfileInput = Omit<Profile, "hasSecret" | "hasTotp">;

export interface ConnectRequest {
  host: string;
  port: number;
  username: string;
  auth: AuthMethod;
  keyPath: string | null;
  /** Kayıtlı profil ise kasadaki parola araması/kaydı için */
  profileId: string | null;
  /** Kullanıcının bu bağlantı için girdiği parola/passphrase; null ise kasaya bakılır */
  secret: string | null;
  /** true ise başarılı girişten sonra secret kasaya kaydedilir (profileId gerekir) */
  saveSecret: boolean;
  /** Atlama sunucusu profili (kasadan okunur); null = doğrudan bağlantı */
  jumpProfileId: string | null;
  /** Atlama sunucusu için kullanıcının girdiği parola/passphrase; null ise kasaya bakılır */
  jumpSecret: string | null;
  /** SSH Agent Forwarding (-A) */
  forwardAgent?: boolean;
  /** SSH keepalive aralığı (saniye) */
  keepaliveSecs?: number | null;
  /** SSH sertifika yolu (-cert.pub) */
  certPath?: string | null;
  /** SSH bağlantısı için HTTP CONNECT / SOCKS5 proxy */
  proxy?: ProxyConfig | null;
  /** SSH sıkıştırma (-C) */
  compression?: boolean;
}

/** FTP klasör aktarımında hedefte var olan dosyaya uygulanan kural */
export type FtpConflict = "overwrite" | "newer" | "skip";

export interface FtpConnectRequest {
  host: string;
  port: number;
  protocol: "ftp" | "ftps" | "ftpes";
  username: string;
  profileId: string | null;
  secret: string | null;
  saveSecret: boolean;
  acceptInvalidCerts?: boolean;
}

export interface HostKeyInfo {
  host: string;
  port: number;
  algorithm: string;
  /** SHA256:base64 biçimi (OpenSSH ile aynı) */
  fingerprint: string;
}

export type ConnectResult =
  | { status: "connected"; connId: string }
  | ({ status: "hostKeyUnknown" } & HostKeyInfo)
  | ({ status: "hostKeyChanged"; previousFingerprint: string } & HostKeyInfo)
  | { status: "needSecret"; kind: "password" | "passphrase"; hop: Hop }
  | { status: "authFailed"; message: string; hop: Hop }
  /** 2FA / keyboard-interactive: sunucu soru soruyor (ör. "Verification code:"). Yanıt: sshAuthRespond(pendingId, …) */
  | { status: "needInteractive"; pendingId: string; hop: Hop; name: string; instructions: string; prompts: InteractivePrompt[] };

export interface InteractivePrompt {
  text: string;
  /** false ise yanıt gizli girilir (parola/kod) */
  echo: boolean;
}

/** Kasadaki güvenilen sunucu anahtarı */
export interface KnownHost {
  /** known_hosts biçimi: `host` veya `[host]:port` */
  host: string;
  algorithm: string;
  /** SHA256:… */
  fingerprint: string;
}

/** Hangi aşamada kullanıcıdan bilgi gerekiyor: atlama sunucusu mu hedef mi. Host anahtarı sonuçlarında host/port zaten aşamayı belirtir. */
export type Hop = "jump" | "target";

export interface VaultStatus {
  /** Kasa dosyası var mı (yoksa ilk kurulum ekranı) */
  exists: boolean;
  unlocked: boolean;
  /** Eski sürümden kalan şifresiz profiles.json var: kasa oluşturulunca içeri alınıp silinir */
  legacyProfiles: boolean;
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

export interface ShellInfo {
  /** local_open bununla seçer; çoğu kabukta yolun kendisi */
  id: string;
  name: string;
  path: string;
  /** Algılamadan gelen argümanlar (ör. WSL: -d <dağıtım>); webview değiştiremez */
  args: string[];
}

export type EntryKind = "file" | "dir" | "symlink" | "other";

export interface FileEntry {
  name: string;
  path: string;
  kind: EntryKind;
  size: number;
  /** unix saniye */
  mtime: number | null;
  /** unix izin bitleri (ör. 0o755); bilinmiyorsa null */
  perms: number | null;
}

export type ForwardKind = "local" | "dynamic" | "remote";

export interface ForwardSpec {
  kind: ForwardKind;
  bindHost: string;
  bindPort: number;
  /** local ve remote yönlendirmede hedef; dynamic'te null */
  destHost: string | null;
  destPort: number | null;
}

export interface ActiveForward {
  id: string;
  connId: string;
  spec: ForwardSpec;
}

// Olaylar (Rust `app.emit`)
export interface TermExitEvent {
  termId: string;
  code: number | null;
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
  /** o an aktarılan dosya (klasör aktarımında değişir) */
  current: string;
}
export interface ForwardClosedEvent {
  forwardId: string;
  error: string | null;
}

export const onTermExit = (cb: (e: TermExitEvent) => void): Promise<UnlistenFn> =>
  listen<TermExitEvent>("term-exit", (e) => cb(e.payload));
export const onSshClosed = (cb: (e: SshClosedEvent) => void): Promise<UnlistenFn> =>
  listen<SshClosedEvent>("ssh-closed", (e) => cb(e.payload));
export const onFtpClosed = (cb: (e: FtpClosedEvent) => void): Promise<UnlistenFn> =>
  listen<FtpClosedEvent>("ftp-closed", (e) => cb(e.payload));
export const onTransferProgress = (cb: (e: TransferProgressEvent) => void): Promise<UnlistenFn> =>
  listen<TransferProgressEvent>("transfer-progress", (e) => cb(e.payload));
/** Klasör aktarımı taranırken bulunan dosya sayısı (toplam henüz bilinmez) */
export interface TransferScanEvent {
  transferId: string;
  files: number;
}
export const onTransferScan = (cb: (e: TransferScanEvent) => void): Promise<UnlistenFn> =>
  listen<TransferScanEvent>("transfer-scan", (e) => cb(e.payload));

/** Var olan klasöre klasör aktarımında içteki aynı adlı dosyalar için kural */
export type FolderPolicy = FtpConflict;
/**
 * Aktarım kimliğine göre klasör kuralı. Kuyruk (transfers) çağrıyı kendi argümanlarıyla yapar;
 * kural buradan eklenir, böylece duraklat/sürdür/yeniden dene de aynı kuralı kullanır.
 */
export const folderPolicies = new Map<string, FolderPolicy>();
export const onForwardClosed = (cb: (e: ForwardClosedEvent) => void): Promise<UnlistenFn> =>
  listen<ForwardClosedEvent>("forward-closed", (e) => cb(e.payload));
/** Arka uç oturum kaydını yazamayıp bıraktı */
export interface SessionLogErrorEvent {
  termId: string;
  message: string;
}
export const onSessionLogError = (cb: (e: SessionLogErrorEvent) => void): Promise<UnlistenFn> =>
  listen<SessionLogErrorEvent>("session-log-error", (e) => cb(e.payload));

/** ~/.ssh/config içindeki joker karakter içermeyen bir Host girdisi */
export interface SshConfigHost {
  alias: string;
  host: string;
  port: number;
  username: string | null;
  keyPath: string | null;
  /** Ham ProxyJump değeri (`[user@]host[:port]`, virgüllü çoklu atlama olabilir) */
  proxyJump: string | null;
}

/** FileZilla / MobaXterm / PuTTY içe aktarım girdisi */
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
  /** Yalnız ssh config: ham ProxyJump değeri */
  proxyJump?: string | null;
}

export interface GeneratedKey {
  privatePath: string;
  publicPath: string;
  publicKey: string;
  fingerprint: string;
}

/** Uzak Linux sunucu özeti; /proc yoksa ssh_stats hata döner */
export interface ServerStats {
  hostname: string;
  /** Önceki örneğe göre CPU kullanımı (%); ilk çağrıda null */
  cpu: number | null;
  cores: number;
  load1: number;
  /** bayt */
  memTotal: number;
  memUsed: number;
  /** lo ve sanal arayüzler hariç ağ hızı, bayt/sn; ilk çağrıda veya sayaç sıfırlanınca null */
  netRx: number | null;
  netTx: number | null;
  /** saniye */
  uptime: number;
  /** `who` oturumları, ada göre sıralı */
  users: { name: string; sessions: number }[];
  /** gerçek dosya sistemleri ("/" önce, en çok 8), bayt */
  disks: { mount: string; total: number; used: number }[];
}

export type ExternalEditStatus = "opened" | "draft" | "offline" | "uploading" | "uploaded" | "error" | "closed";

export interface ExternalEditPreview {
  baseline: string;
  draft: string;
  remote: string | null;
  issue: string | null;
}

export interface ExternalEditEvent {
  editId: string;
  connId: string;
  remotePath: string;
  status: ExternalEditStatus;
  message: string | null;
}

/** Kasa kilitlendi (elle, süre dolunca veya başka bir pencereden) */
export const onVaultLocked = (cb: () => void): Promise<UnlistenFn> => listen("vault-locked", () => cb());

export const onExternalEdit = (cb: (e: ExternalEditEvent) => void): Promise<UnlistenFn> =>
  listen<ExternalEditEvent>("external-edit", (e) => cb(e.payload));

/** Terminal çıktısı ham bayt olarak gelir (Channel<&[u8]> → ArrayBuffer) */
export type TermOutput = (bytes: Uint8Array) => void;

function outputChannel(onOutput: TermOutput): Channel<ArrayBuffer> {
  const ch = new Channel<ArrayBuffer>();
  ch.onmessage = (buf) => onOutput(new Uint8Array(buf));
  return ch;
}

export const api = {
  // Ana kasa: kilitliyken profil, parola, known_hosts ve komut gerektiren her komut "Kasa kilitli" hatası döner
  vaultStatus: () => invoke<VaultStatus>("vault_status"),
  /** İlk kurulum; en az 10 karakter. Eski profiles.json varsa içeri alır ve siler. Kasa açık döner. */
  vaultCreate: (password: string) => invoke<void>("vault_create", { password }),
  /** Yanlış parolada "Ana parola yanlış" (art arda denemelerde gecikme artar) */
  vaultUnlock: (password: string) => invoke<void>("vault_unlock", { password }),
  /** OS anahtarlığında hatırlanan kasa anahtarıyla açar */
  vaultUnlockRemembered: () => invoke<void>("vault_unlock_remembered"),
  /** Açık kasanın anahtarını OS anahtarlığına yazar (true) ya da siler (false) */
  vaultRemember: (enabled: boolean) => invoke<void>("vault_remember", { enabled }),
  vaultLock: () => invoke<void>("vault_lock"),
  vaultChangePassword: (current: string, next: string) => invoke<void>("vault_change_password", { current, next }),
  /** Kasayı ve içindeki her şeyi kalıcı olarak siler (geri alınamaz) */
  vaultReset: () => invoke<void>("vault_reset"),
  /** Profilleri, parolaları, komutları ve known_hosts'u ayrı bir parolayla şifreli dosyaya yazar */
  vaultExport: (path: string, password: string) => invoke<void>("vault_export", { path, password }),
  /** Şifreli dışa aktarma dosyasını birleştirir; eklenen profil sayısını döner */
  vaultImport: (path: string, password: string) => invoke<number>("vault_import", { path, password }),
  /** Kasa klasörü (BYO senkronizasyon: Syncthing/Nextcloud/iCloud/Git) */
  vaultLocationGet: () => invoke<VaultLocation>("vault_location_get"),
  vaultLocationSet: (dir: string | null) => invoke<VaultLocation>("vault_location_set", { dir }),

  snippetsGet: () => invoke<Snippet[]>("snippets_get"),
  snippetsSet: (snippets: Snippet[]) => invoke<void>("snippets_set", { snippets }),

  /** true: güncellemeleri işletim sisteminin paket yöneticisi yapar (Arch); uygulama içi güncelleme kapalı */
  updatesManagedExternally: () => invoke<boolean>("updates_managed_externally"),

  /** Pencere içeriğini ekran görüntüsü/kayıttan gizler (Windows, macOS; Linux'ta etkisiz) */
  setContentProtection: (enabled: boolean) => invoke<void>("set_content_protection", { enabled }),
  setCloseToTray: (enabled: boolean, showLabel: string, quitLabel: string) =>
    invoke<void>("set_close_to_tray", { enabled, showLabel, quitLabel }),
  setStartMinimized: (enabled: boolean) => invoke<void>("set_start_minimized", { enabled }),

  // Profiller ve gizli bilgiler (kasada)
  profilesList: () => invoke<Profile[]>("profiles_list"),
  profileSave: (profile: ProfileInput) => invoke<Profile>("profile_save", { profile }),
  profileDelete: (id: string) => invoke<void>("profile_delete", { id }),
  secretSet: (profileId: string, secret: string) => invoke<void>("secret_set", { profileId, secret }),
  secretClear: (profileId: string) => invoke<void>("secret_clear", { profileId }),
  totpSet: (profileId: string, secret: string) => invoke<void>("totp_set", { profileId, secret }),
  totpClear: (profileId: string) => invoke<void>("totp_clear", { profileId }),
  totpCode: (profileId: string) => invoke<TotpCode>("totp_code", { profileId }),

  // Terminaller (yerel ve SSH aynı kayıt defterini kullanır)
  localShells: () => invoke<ShellInfo[]>("local_shells"),
  localOpen: (shell: string | null, cwd: string | null, cols: number, rows: number, onOutput: TermOutput) =>
    invoke<string>("local_open", { shell, cwd, cols, rows, onData: outputChannel(onOutput) }),
  sshOpenShell: (connId: string, cols: number, rows: number, onOutput: TermOutput) =>
    invoke<string>("ssh_open_shell", { connId, cols, rows, onData: outputChannel(onOutput) }),
  termWrite: (termId: string, data: string) => invoke<void>("term_write", { termId, data }),
  termWriteRaw: (termId: string, data: number[]) => invoke<void>("term_write_raw", { termId, data }),
  /** Akış denetimi: xterm'in işlediği bayt sayısı (yerel terminal 4 MiB onaysız veride okumayı bekletir) */
  termAck: (termId: string, bytes: number) => invoke<void>("term_ack", { termId, bytes }),
  termResize: (termId: string, cols: number, rows: number) => invoke<void>("term_resize", { termId, cols, rows }),
  termClose: (termId: string) => invoke<void>("term_close", { termId }),

  // SSH bağlantısı ve host anahtarları
  sshConnect: (req: ConnectRequest) => invoke<ConnectResult>("ssh_connect", { req }),
  sshDefaultKeys: () => invoke<string[]>("ssh_default_keys"),
  /** Son bağlantı denemesinde görülen anahtarı known_hosts'a yazar; replace=true değişmiş anahtarın yerine koyar */
  sshTrustHostKey: (host: string, port: number, fingerprint: string, replace: boolean) =>
    invoke<void>("ssh_trust_host_key", { host, port, fingerprint, replace }),
  sshDisconnect: (connId: string) => invoke<void>("ssh_disconnect", { connId }),
  /** needInteractive yanıtları; sonuç yeniden ConnectResult (bağlandı, yeni soru, authFailed …) */
  sshAuthRespond: (pendingId: string, responses: string[]) =>
    invoke<ConnectResult>("ssh_auth_respond", { pendingId, responses }),
  sshAuthCancel: (pendingId: string) => invoke<void>("ssh_auth_cancel", { pendingId }),

  knownHostsList: () => invoke<KnownHost[]>("known_hosts_list"),
  knownHostsRemove: (host: string, fingerprint: string) => invoke<void>("known_hosts_remove", { host, fingerprint }),

  /** Terminal çıktısını dosyaya yazmaya başlar (path mutlak); plain=true ANSI renk/kontrol dizilerini ayıklar */
  sessionLogStart: (termId: string, path: string, plain: boolean) =>
    invoke<void>("session_log_start", { termId, path, plain }),
  sessionLogStop: (termId: string) => invoke<void>("session_log_stop", { termId }),

  // Yerel dosya sistemi (çift panelli dosya yöneticisi)
  fsHome: () => invoke<string>("fs_home"),
  fsList: (path: string) => invoke<FileEntry[]>("fs_list", { path }),
  fsMkdir: (path: string) => invoke<void>("fs_mkdir", { path }),
  fsRename: (from: string, to: string) => invoke<void>("fs_rename", { from, to }),
  fsRemove: (path: string, recursive: boolean) => invoke<void>("fs_remove", { path, recursive }),
  /** Geri Dönüşüm Kutusu / Çöp; başarısızsa kalıcı silmeye düşmez */
  fsTrash: (paths: string[]) => invoke<void>("fs_trash", { paths }),
  /** Hedefte var olanın üzerine yazmaz */
  fsCopy: (from: string, to: string) => invoke<void>("fs_copy", { from, to }),
  fsReadText: (path: string) => invoke<string>("fs_read_text", { path }),
  fsWriteText: (path: string, content: string) => invoke<void>("fs_write_text", { path, content }),

  // SFTP (bağlantı başına tek SFTP oturumu, gerektiğinde açılır)
  sftpHome: (connId: string) => invoke<string>("sftp_home", { connId }),
  sftpList: (connId: string, path: string) => invoke<FileEntry[]>("sftp_list", { connId, path }),
  sftpMkdir: (connId: string, path: string) => invoke<void>("sftp_mkdir", { connId, path }),
  sftpRename: (connId: string, from: string, to: string) => invoke<void>("sftp_rename", { connId, from, to }),
  sftpRemove: (connId: string, path: string, recursive: boolean) =>
    invoke<void>("sftp_remove", { connId, path, recursive }),
  sftpChmod: (connId: string, path: string, mode: number, recursive?: boolean) =>
    invoke<void>("sftp_chmod", recursive ? { connId, path, mode, recursive } : { connId, path, mode }),
  sftpChown: (connId: string, path: string, uid: number | null, gid: number | null, recursive = false) =>
    invoke<void>("sftp_chown", { connId, path, uid, gid, recursive }),
  sftpReadlink: (connId: string, path: string) => invoke<string>("sftp_readlink", { connId, path }),
  sftpSymlink: (connId: string, target: string, linkPath: string) =>
    invoke<void>("sftp_symlink", { connId, target, linkPath }),
  /** En fazla 5 MiB; daha büyükse hata */
  sftpReadText: (connId: string, path: string) => invoke<string>("sftp_read_text", { connId, path }),
  sftpWriteText: (connId: string, path: string, content: string, expectedBaseline?: string) =>
    invoke<void>(
      "sftp_write_text",
      expectedBaseline !== undefined ? { connId, path, content, expectedBaseline } : { connId, path, content },
    ),
  /** Dosya veya klasör (özyinelemeli). İlerleme: transfer-progress olayı */
  /** resume: yarım parça (`.part`) kaynaktan küçükse kaldığı yerden sürer; hata/duraklatmada parça saklanır */
  sftpDownload: (connId: string, remotePath: string, localPath: string, transferId: string, resume = false) =>
    invoke<void>("sftp_download", { connId, remotePath, localPath, transferId, resume, policy: folderPolicies.get(transferId) }),
  sftpUpload: (connId: string, localPath: string, remotePath: string, transferId: string, resume = false) =>
    invoke<void>("sftp_upload", { connId, localPath, remotePath, transferId, resume, policy: folderPolicies.get(transferId) }),
  /** Sunucudan sunucuya (Remote A -> Remote B) yerel diske yazmadan bellek üzerinden akışlı kopyalama */
  sftpRemoteCopy: (
    srcConnId: string,
    srcPath: string,
    dstConnId: string,
    dstPath: string,
    transferId: string,
    resume = false,
  ) => invoke<void>("sftp_remote_copy", { srcConnId, srcPath, dstConnId, dstPath, transferId, resume }),
  /** Durdurur ve parçayı siler; aktarım "err.sftp.cancelled" ile döner */
  sftpDragPrepare: (id: string, names: string[]) => invoke<string>("sftp_drag_prepare", { id, names }),
  sftpDragStart: (id: string, names: string[]) => invoke<void>("sftp_drag_start", { id, names }),
  transferCancel: (transferId: string) => invoke<void>("transfer_cancel", { transferId }),
  /** Durdurur, parçayı sürdürme için saklar; aktarım "err.transfer.paused" ile döner */
  transferPause: (transferId: string) => invoke<void>("transfer_pause", { transferId }),
  /** Duraklatılmış/başarısız aktarımın saklanan yarım parçasını siler */
  transferDiscard: (transferId: string) => invoke<void>("transfer_discard", { transferId }),
  /** Bağlantı yenilendiğinde uzak yarım parçaları yeni connId'ye taşır */
  transferRebindConn: (oldConnId: string, newConnId: string) =>
    invoke<void>("transfer_rebind_conn", { oldConnId, newConnId }),
  /** Yön başına ortak hız sınırı (bayt/sn, 0 = sınırsız), çalışan aktarımlara hemen uygulanır */
  transferSetLimits: (downloadBps: number, uploadBps: number) =>
    invoke<void>("transfer_set_limits", { downloadBps, uploadBps }),

  // Port yönlendirme
  forwardStart: (connId: string, spec: ForwardSpec) => invoke<string>("forward_start", { connId, spec }),
  forwardStop: (forwardId: string) => invoke<void>("forward_stop", { forwardId }),
  forwardList: () => invoke<ActiveForward[]>("forward_list"),

  // ~/.ssh/config, FileZilla, MobaXterm, PuTTY ve WinSCP içe aktarma (yalnızca okur)
  sshConfigHosts: () => invoke<SshConfigHost[]>("ssh_config_hosts"),
  importFilezilla: (path?: string | null) => invoke<ImportedHost[]>("import_filezilla", { path: path ?? null }),
  /** path yoksa Windows'ta MobaXterm.ini ya da kayıt defteri otomatik okunur */
  importMobaxterm: (path: string | null, masterPassword?: string | null) =>
    invoke<ImportedHost[]>("import_mobaxterm", { path, masterPassword: masterPassword ?? null }),
  importPutty: (path: string) => invoke<ImportedHost[]>("import_putty", { path }),
  importWinscp: (path: string) => invoke<ImportedHost[]>("import_winscp", { path }),

  // FTP / FTPS / FTPES dosya yöneticisi
  ftpConnect: (req: FtpConnectRequest) => invoke<string>("ftp_connect", { req }),
  ftpDisconnect: (connId: string) => invoke<void>("ftp_disconnect", { connId }),
  ftpHome: (connId: string) => invoke<string>("ftp_home", { connId }),
  ftpList: (connId: string, path: string) => invoke<FileEntry[]>("ftp_list", { connId, path }),
  ftpMkdir: (connId: string, path: string) => invoke<void>("ftp_mkdir", { connId, path }),
  ftpRename: (connId: string, from: string, to: string) => invoke<void>("ftp_rename", { connId, from, to }),
  ftpRemove: (connId: string, path: string, recursive: boolean) =>
    invoke<void>("ftp_remove", { connId, path, recursive }),
  ftpReadText: (connId: string, path: string) => invoke<string>("ftp_read_text", { connId, path }),
  ftpWriteText: (connId: string, path: string, content: string) =>
    invoke<void>("ftp_write_text", { connId, path, content }),
  /** Dosya veya klasör (özyinelemeli; policy klasör içindeki var olan dosyalara uygulanır). Ayrı aktarım bağlantısında çalışır */
  ftpDownload: (connId: string, remotePath: string, localPath: string, transferId: string, policy: FtpConflict = "overwrite") =>
    invoke<void>("ftp_download", { connId, remotePath, localPath, transferId, policy }),
  ftpUpload: (connId: string, localPath: string, remotePath: string, transferId: string, policy: FtpConflict = "overwrite") =>
    invoke<void>("ftp_upload", { connId, localPath, remotePath, transferId, policy }),
  /** Aktarım "err.sftp.cancelled" ile döner */
  ftpTransferCancel: (transferId: string) => invoke<void>("ftp_transfer_cancel", { transferId }),
  /** SITE CHMOD; sunucu desteklemiyorsa "err.ftp.chmodUnsupported" */
  ftpChmod: (connId: string, path: string, mode: number) => invoke<void>("ftp_chmod", { connId, path, mode }),

  // SSH anahtar üretici ve ssh-copy-id
  sshKeygen: (name: string, passphrase?: string | null) =>
    invoke<GeneratedKey>("ssh_keygen", { name, passphrase: passphrase ?? null }),
  sshCopyId: (connId: string, pubKeyPath: string) => invoke<void>("ssh_copy_id", { connId, pubKeyPath }),

  // Seri port ve Telnet oturumları
  serialPorts: () => invoke<string[]>("serial_ports"),
  serialOpen: (port: string, baud: number, onOutput: (data: Uint8Array) => void) =>
    invoke<string>("serial_open", { port, baud, onData: outputChannel(onOutput) }),
  telnetOpen: (host: string, port: number, cols: number, rows: number, onOutput: TermOutput) =>
    invoke<string>("telnet_open", { host, port, cols, rows, onData: outputChannel(onOutput) }),

  // Harici URL açıcı (yalnızca http/https)
  openExternalUrl: (url: string) => invoke<void>("open_external_url", { url }),

  // SFTP görsel önizleme, uzak arama ve arşivleme
  sftpReadBytes: (connId: string, path: string) => invoke<string>("sftp_read_bytes", { connId, path }),
  sshRemoteFind: (connId: string, dir: string, query: string) =>
    invoke<string[]>("ssh_remote_find", { connId, dir, query }),
  sshRemoteArchive: (connId: string, dir: string, names: string[], archiveName: string) =>
    invoke<void>("ssh_remote_archive", { connId, dir, names, archiveName }),
  sshRemoteExtract: (connId: string, archivePath: string, destDir: string) =>
    invoke<void>("ssh_remote_extract", { connId, archivePath, destDir }),

  // Sunucu durumu (exec kanalıyla /proc okunur)
  sshStats: (connId: string) => invoke<ServerStats>("ssh_stats", { connId }),

  /** Uzak dosyayı geçici klasöre indirip yerel editörde açar; her kaydedişte geri yükler. editor null = sistem varsayılanı */
  externalEditLocal: (path: string, editor: string | null) => invoke<void>("external_edit_local", { path, editor }),
  externalEditOpen: (connId: string, remotePath: string, editor: string | null, review?: true) =>
    invoke<string>("external_edit_open", { connId, remotePath, editor, ...(review && { review }) }),
  externalEditPreview: (editId: string) => invoke<ExternalEditPreview>("external_edit_preview", { editId }),
  externalEditSaveReview: (editId: string, draft: string) => invoke<void>("external_edit_save_review", { editId, draft }),
  /** İzlemeyi bırakır ve geçici dosyayı siler */
  externalEditStop: (editId: string) => invoke<void>("external_edit_stop", { editId }),
};
