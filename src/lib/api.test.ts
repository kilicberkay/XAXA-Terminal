import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockWindows } from "@tauri-apps/api/mocks";
import { Channel } from "@tauri-apps/api/core";
import * as apiModule from "./api";
import { SERIAL_VIEW_DEFAULTS, api, onBrokerActivity, onBrokerApproval, onBrokerApprovalResolved, onBrokerStatusChanged, onDragOutEnd, onDragOutFetch, onExternalEdit, onForwardClosed, onFtpClosed, onLaunchRequest, onOpProgress, onQuitRequested, onRdpCapabilities, onRdpClipboard, onRdpClosed, onRdpCursor, onRdpMonitorsClosed, onRdpNativeFailed, onRdpNativeSaved, onRdpStats, onSessionLogError, onSshClosed, onSshSign, onSshWarning, onTermEcho, onTermExit, onTransferProgress,
  onTransferScan, onVaultConflict, onVaultForeign, onVaultLocked, onVaultReset, onVaultSynced, onVaultUnlocked, onVncClipboard, onVncClosed, onVncStats, profileInput, type ConnectRequest, type FileVersionInput, type ForwardSpec, type FtpConnectRequest, type ProfileInput, type RdpConnectRequest, type RdpMonitorInput, type RdpNativeLaunchRequest, type S3ConnectRequest, type Snippet, type VncConnectRequest, type WebDavConnectRequest } from "./api";
import { deferred, ipc, settle } from "./test-utils";

let io: ReturnType<typeof ipc>;
beforeEach(() => {
  io = ipc();
  mockWindows("main");
});
afterEach(() => clearMocks());

const req: ConnectRequest = {
  host: "h",
  port: 22,
  username: "u",
  auth: "password",
  keyPath: null,
  profileId: "p1",
  secret: "s",
  saveSecret: true,
  jumpProfileId: null,
  jumpSecrets: {},
};
const ftpReq: FtpConnectRequest = {
  host: "ftp.example.com",
  port: 21,
  protocol: "ftpes",
  username: "u",
  profileId: "p1",
  secret: "s",
  saveSecret: false,
};
const s3Req: S3ConnectRequest = {
  endpoint: "https://s3.us-east-1.amazonaws.com",
  region: "us-east-1",
  bucket: "my-bucket",
  pathStyle: false,
  accessKey: "AKIA123",
  profileId: "p2",
  secret: "sec",
  saveSecret: true,
};
const webdavReq: WebDavConnectRequest = {
  host: "dav.example.com",
  port: 443,
  tls: true,
  basePath: "/remote.php/dav/files/u",
  username: "u",
  profileId: "p3",
  secret: "pw",
  saveSecret: false,
};
const vncReq: VncConnectRequest = {
  host: "desktop.example.com",
  port: 5900,
  profileId: "p4",
  secret: "pw",
  saveSecret: false,
  jumpProfileId: "j1",
  viewOnly: false,
};
const rdpReq: RdpConnectRequest = {
  host: "win.example.com",
  port: 3389,
  username: "Administrator",
  domain: "CORP",
  width: 1280,
  height: 720,
  profileId: "p5",
  secret: "pw",
  saveSecret: false,
  jumpProfileId: "j1",
  viewOnly: false,
};
const rdpNativeReq: RdpNativeLaunchRequest = {
  host: "win.example.com",
  port: 3389,
  username: "Administrator",
  domain: "CORP",
  profileId: "p5",
  secret: "pw",
  saveSecret: false,
  jumpProfileId: "j1",
  quality: "lan",
  audio: true,
  microphone: false,
  multiMonitor: true,
};
const profile: ProfileInput = { id: "", name: "n", group: null, host: "h", port: 22, username: "u", auth: "key", keyPath: "/k", jumpProfileId: null };
const snippets: Snippet[] = [{ id: "1", name: "a", command: "ls", execute: true }];
const spec: ForwardSpec = { kind: "local", bindHost: "127.0.0.1", bindPort: 8080, destHost: "db.example", destPort: 5432 };
const rdpMonitors: RdpMonitorInput[] = [{ left: 0, top: 0, width: 1920, height: 1080, isPrimary: true, scaleFactor: 100 }];
const monitorWinOpts = { connId: "r1", monitorIndex: 1, x: 1920, y: 0, width: 1920, height: 1080, offsetX: 1920, offsetY: 0, viewW: 1920, viewH: 1080, protected: true, keyboardGrab: true, unicodeInput: false, viewOnly: false };

type Case = [keyof typeof api, unknown[], string, Record<string, unknown> | ArrayBuffer];
// [function, arguments, Rust command, expected camelCase arguments]
const versionInput: FileVersionInput = {
  sessionId: "s1", profileId: null, protocol: "sftp", host: "user@192.0.2.10:22", path: "/etc/app.conf",
  before: "a", after: "b", sudo: false, eol: "lf", bom: false,
};
const imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer;
const cases: Case[] = [
  ["vaultStatus", [], "vault_status", {}],
  ["vaultMergeConflicts", [], "vault_merge_conflicts", {}],
  ["vaultCreate", ["test-password"], "vault_create", { password: "test-password" }],
  ["vaultUnlock", ["test-password"], "vault_unlock", { password: "test-password" }],
  ["vaultUnlockBackup", ["test-password"], "vault_unlock_backup", { password: "test-password" }],
  ["vaultLock", [], "vault_lock", {}],
  ["vaultChangePassword", ["a", "b"], "vault_change_password", { current: "a", next: "b" }],
  ["vaultReset", [], "vault_reset", {}],
  ["vaultUnlockRemembered", [], "vault_unlock_remembered", {}],
  ["vaultRemember", [true], "vault_remember", { enabled: true }],
  ["vaultExport", ["/d.xaxa", "p", null], "vault_export", { path: "/d.xaxa", password: "p", settings: null }],
  ["vaultImport", ["/d.xaxa", "p"], "vault_import", { path: "/d.xaxa", password: "p" }],
  ["vaultLocationGet", [], "vault_location_get", {}],
  ["vaultLocationSet", ["/sync/xaxa", true], "vault_location_set", { dir: "/sync/xaxa", switchVault: true }],
  ["vaultUseDefaultFolder", [], "vault_use_default_folder", {}],
  ["snippetsGet", [], "snippets_get", {}],
  ["snippetsSet", [snippets, []], "snippets_set", { snippets, base: [] }],
  ["updatesManagedExternally", [], "updates_managed_externally", {}],
  ["setContentProtection", [true], "set_content_protection", { enabled: true }],
  ["desktopSession", [], "desktop_session", {}],
  ["testX11Display", [":0"], "test_x11_display", { display: ":0" }],
  ["setCloseToTray", [false, "Open XAXA", "Quit"], "set_close_to_tray", { enabled: false, showLabel: "Open XAXA", quitLabel: "Quit" }],
  ["setStartMinimized", [true], "set_start_minimized", { enabled: true }],
  ["setWindowBackground", [true], "set_window_background", { dark: true }],
  ["setQuitConfirm", [true], "set_quit_confirm", { enabled: true }],
  ["appQuit", [], "app_quit", {}],
  ["appShow", [], "app_show", {}],
  ["profilesList", [], "profiles_list", {}],
  ["profileSave", [profile], "profile_save", { profile }],
  ["profilesImport", [[{ profile, secret: "s", jumpItem: 0 }]], "profiles_import", { items: [{ profile, secret: "s", jumpItem: 0 }] }],
  ["profileDelete", ["p1"], "profile_delete", { id: "p1" }],
  ["profileRestore", ["p1"], "profile_restore", { id: "p1" }],
  ["trashEmpty", [], "trash_empty", {}],
  ["scrollbackRead", [], "scrollback_read", {}],
  ["scrollbackWrite", ["text"], "scrollback_write", { text: "text" }],
  ["historyGet", [], "history_get", {}],
  ["historyAppend", [[{ id: "e1" }]], "history_append", { events: [{ id: "e1" }] }],
  ["clipboardGet", [], "clipboard_get", {}],
  ["clipboardAdd", [[{ id: "c1" }]], "clipboard_add", { entries: [{ id: "c1" }] }],
  ["clipboardEdit", [{ clear: true }], "clipboard_edit", { edit: { clear: true } }],
  ["clipboardConcealed", [], "clipboard_concealed", {}],
  ["historyClear", [], "history_clear", {}],
  ["versionsPut", [versionInput], "versions_put", { version: versionInput }],
  ["versionsGet", ["v1"], "versions_get", { id: "v1" }],
  ["versionsList", [], "versions_list", {}],
  ["versionsClear", [], "versions_clear", {}],
  ["secretSet", ["p1", "s"], "secret_set", { profileId: "p1", secret: "s" }],
  ["secretClear", ["p1"], "secret_clear", { profileId: "p1" }],
  ["secretImportSshKeyFile", ["p1", "/k/id"], "secret_import_ssh_key_file", { profileId: "p1", path: "/k/id" }],
  ["secretDeleteSshKey", ["p1"], "secret_delete_ssh_key", { profileId: "p1" }],
  ["totpSet", ["p1", "JBSWY3DPEHPK3PXP"], "totp_set", { profileId: "p1", secret: "JBSWY3DPEHPK3PXP" }],
  ["totpClear", ["p1"], "totp_clear", { profileId: "p1" }],
  ["proxySecretSet", ["p1", "s3cret"], "proxy_secret_set", { profileId: "p1", secret: "s3cret" }],
  ["proxySecretClear", ["p1"], "proxy_secret_clear", { profileId: "p1" }],
  ["totpCode", ["p1"], "totp_code", { profileId: "p1" }],
  ["localShells", [], "local_shells", {}],
  ["localHostname", [], "local_hostname", {}],
  ["localFolderTarget", ["/home/user/app"], "local_folder_target", { path: "/home/user/app" }],
  ["localListeningPorts", [["t1", "t2"]], "local_listening_ports", { termIds: ["t1", "t2"] }],
  ["gitHead", ["/home/deploy/app", "Ubuntu"], "git_head", { path: "/home/deploy/app", distro: "Ubuntu", counts: true }],
  ["gitChangeSummary", ["/r", null], "git_change_summary", { path: "/r", distro: null, badge: false }],
  ["gitChangedFiles", ["/r", "Ubuntu"], "git_changed_files", { path: "/r", distro: "Ubuntu", base: null }],
  ["gitFileDiff", ["/r", null, "new.txt", "old.txt"], "git_file_diff", { path: "/r", distro: null, file: "new.txt", orig: "old.txt", base: null }],
  ["gitWorktrees", ["/r", null], "git_worktrees", { path: "/r", distro: null }],
  ["gitWorktreeAdd", ["/r", null, "feat/x", "main"], "git_worktree_add", { path: "/r", distro: null, branch: "feat/x", base: "main" }],
  ["gitWorktreeRemove", ["/r-worktrees/feat-x", null], "git_worktree_remove", { path: "/r-worktrees/feat-x", distro: null }],
  ["gitWorktreePrune", ["/r", null, "/r-worktrees/gone"], "git_worktree_prune", { path: "/r", distro: null, worktree: "/r-worktrees/gone" }],
  ["gitSnapshot", ["/r", null], "git_snapshot", { path: "/r", distro: null }],
  ["gitDiffStat", ["/r", "Ubuntu", "a".repeat(40)], "git_diff_stat", { path: "/r", distro: "Ubuntu", base: "a".repeat(40) }],
  ["termControl", ["t1", { dtr: true }], "term_control", { termId: "t1", control: { dtr: true } }],
  ["termWrite", ["t1", "ls\r"], "term_write", { termId: "t1", data: "ls\r" }],
  ["termZmodemCancel", ["t1", 2], "term_zmodem_cancel", { termId: "t1", generation: 2 }],
  ["termZmodem", ["t1", "/tmp/a", true, 2, () => {}], "term_zmodem", { termId: "t1", path: "/tmp/a", upload: true, generation: 2, onProgress: expect.anything() }],
  ["termWriteRaw", ["t1", [0x7f, 0xff]], "term_write_raw", { termId: "t1", data: [0x7f, 0xff] }],
  ["termAck", ["t1", 131072], "term_ack", { termId: "t1", bytes: 131072, generation: 0 }],
  ["termAck", ["t1", 131072, 2], "term_ack", { termId: "t1", bytes: 131072, generation: 2 }],
  ["termResize", ["t1", 80, 24], "term_resize", { termId: "t1", cols: 80, rows: 24 }],
  ["termClose", ["t1"], "term_close", { termId: "t1" }],
  ["tabWindowOpen", [true], "tab_window_open", { protected: true }],
  ["tabWindowClose", [], "tab_window_close", { label: null }],
  ["tabWindowFocus", ["tab-1"], "tab_window_focus", { label: "tab-1" }],
  ["profileTrashIds", [], "profile_trash_ids", {}],
  ["credentialsList", [], "credentials_list", {}],
  ["identitySave", [{ id: "", name: "ops", username: "ops", auth: "password" as const }], "identity_save", { identity: { id: "", name: "ops", username: "ops", auth: "password" as const }, secret: null }],
  ["identitySave", [{ id: "", name: "ops", username: "ops", auth: "password" as const }, ""], "identity_save", { identity: { id: "", name: "ops", username: "ops", auth: "password" as const }, secret: "" }],
  ["identityDelete", ["i1"], "identity_delete", { id: "i1" }],
  ["groupDefaultsSet", ["prod", { username: "deploy" }], "group_defaults_set", { group: "prod", defaults: { username: "deploy" } }],
  ["groupDefaultsMove", ["prod", "test"], "group_defaults_move", { from: "prod", to: "test" }],
  ["tabWindowClose", ["tab-2"], "tab_window_close", { label: "tab-2" }],
  ["sshCancelAutoReconnects", [], "ssh_cancel_auto_reconnects", {}],
  ["sshConnect", [req], "ssh_connect", { req }],
  ["sshTrustHostKey", ["h", 2222, "SHA256:x", true], "ssh_trust_host_key", { host: "h", port: 2222, fingerprint: "SHA256:x", replace: true, once: false }],
  ["sshTrustHostKey", ["h", 2222, "SHA256:x", false, true], "ssh_trust_host_key", { host: "h", port: 2222, fingerprint: "SHA256:x", replace: false, once: true }],
  ["sshDisconnect", ["c1"], "ssh_disconnect", { connId: "c1" }],
  ["sshProbe", ["c1"], "ssh_probe", { connId: "c1" }],
  ["sshAuthRespond", ["pd", ["123"]], "ssh_auth_respond", { pendingId: "pd", responses: ["123"] }],
  ["sshSignReply", ["a", false], "ssh_sign_reply", { id: "a", allow: false }],
  ["sshAuthCancel", ["pd"], "ssh_auth_cancel", { pendingId: "pd" }],
  ["knownHostsList", [], "known_hosts_list", {}],
  ["knownHostsRemove", ["[h]:2222", "SHA256:x"], "known_hosts_remove", { host: "[h]:2222", fingerprint: "SHA256:x" }],
  ["sessionLogStart", ["t1", "/a.log", true], "session_log_start", { termId: "t1", path: "/a.log", plain: true }],
  ["sessionLogStop", ["t1"], "session_log_stop", { termId: "t1" }],
  ["sessionLogPath", ["t1"], "session_log_path", { termId: "t1" }],
  ["sessionLogDefaultDir", [], "session_log_default_dir", {}],
  ["fsHome", [], "fs_home", {}],
  ["fsList", ["/home"], "fs_list", { path: "/home" }],
  ["fsMkdir", ["/home/new"], "fs_mkdir", { path: "/home/new" }],
  ["fsRename", ["/home/old", "/home/new"], "fs_rename", { from: "/home/old", to: "/home/new" }],
  ["fsRemove", ["/home/old", true], "fs_remove", { path: "/home/old", recursive: true }],
  ["fsTrash", [["/home/a", "/home/b"]], "fs_trash", { paths: ["/home/a", "/home/b"] }],
  ["fsCopy", ["/home/a", "/home/b"], "fs_copy", { from: "/home/a", to: "/home/b" }],
  ["fsReadText", ["/home/f.txt"], "fs_read_text", { path: "/home/f.txt" }],
  ["fsReadBytes", ["/home/f.png"], "fs_read_bytes", { path: "/home/f.png" }],
  ["fsWriteText", ["/home/f.txt", "hi"], "fs_write_text", { path: "/home/f.txt", content: "hi" }],
  // Raw request body: the bytes are not wrapped in a JSON object
  ["fsWriteTempImage", [imageBytes], "fs_write_temp_image", imageBytes],
  ["externalEditLocal", ["/f", null], "external_edit_local", { path: "/f", editor: null }],
  ["sftpHome", ["c1"], "sftp_home", { connId: "c1" }],
  ["sftpList", ["c1", "/"], "sftp_list", { connId: "c1", path: "/" }],
  ["sftpMkdir", ["c1", "/d"], "sftp_mkdir", { connId: "c1", path: "/d" }],
  ["sftpRename", ["c1", "/a", "/b"], "sftp_rename", { connId: "c1", from: "/a", to: "/b" }],
  ["opCancel", ["o1"], "op_cancel", { id: "o1" }],
  ["fsRemoveMoved", ["/d", ["/d/a"], ["/d"]], "fs_remove_moved", { path: "/d", files: ["/d/a"], dirs: ["/d"] }],
  ["sftpRemoveMoved", ["c1", "/d", ["/d/a"], ["/d"]], "sftp_remove_moved", { connId: "c1", path: "/d", files: ["/d/a"], dirs: ["/d"] }],
  ["ftpRemoveMoved", ["f1", "/d", ["/d/a"], ["/d"]], "ftp_remove_moved", { connId: "f1", path: "/d", files: ["/d/a"], dirs: ["/d"] }],
  ["sftpRemove", ["c1", "/d", true], "sftp_remove", { connId: "c1", path: "/d", recursive: true }],
  ["sftpChmod", ["c1", "/f", 0o644], "sftp_chmod", { connId: "c1", path: "/f", mode: 0o644 }],
  ["sftpChmod", ["c1", "/d", 0o755, true], "sftp_chmod", { connId: "c1", path: "/d", mode: 0o755, recursive: true }],
  ["sftpChown", ["c1", "/f", 1000, 1000, false], "sftp_chown", { connId: "c1", path: "/f", uid: 1000, gid: 1000, recursive: false }],
  ["sftpReadlink", ["c1", "/l"], "sftp_readlink", { connId: "c1", path: "/l" }],
  ["sftpStat", ["c1", ["/a", "/b"]], "sftp_stat", { connId: "c1", paths: ["/a", "/b"] }],
  ["fsReveal", ["/home/f.txt"], "fs_reveal", { path: "/home/f.txt" }],
  ["folderReveal", ["/home/user/app", "Ubuntu"], "folder_reveal", { path: "/home/user/app", distro: "Ubuntu" }],
  ["sftpReadText", ["c1", "/f"], "sftp_read_text", { connId: "c1", path: "/f" }],
  ["sftpWriteText", ["c1", "/f", "x"], "sftp_write_text", { connId: "c1", path: "/f", content: "x" }],
  ["sftpWriteTextSudo", ["c1", "/etc/hosts", "127.0.0.1 localhost", "pw"], "sftp_write_text_sudo", { connId: "c1", path: "/etc/hosts", content: "127.0.0.1 localhost", password: "pw" }],
  ["sftpWriteTextSudo", ["c1", "/etc/hosts", "127.0.0.1 localhost", null], "sftp_write_text_sudo", { connId: "c1", path: "/etc/hosts", content: "127.0.0.1 localhost", password: null }],
  ["sftpDownload", ["c1", "/r", "/l", "tr"], "sftp_download", { connId: "c1", remotePath: "/r", localPath: "/l", transferId: "tr", resume: false }],
  ["sftpDownload", ["c1", "/r", "/l", "tr", true], "sftp_download", { connId: "c1", remotePath: "/r", localPath: "/l", transferId: "tr", resume: true }],
  ["sftpUpload", ["c1", "/l", "/r", "tr"], "sftp_upload", { connId: "c1", localPath: "/l", remotePath: "/r", transferId: "tr", resume: false }],
  ["sftpUpload", ["c1", "/l", "/r", "tr", true], "sftp_upload", { connId: "c1", localPath: "/l", remotePath: "/r", transferId: "tr", resume: true }],
  [
    "sftpRemoteCopy",
    ["c1", "/a", "c2", "/b", "tr", false],
    "sftp_remote_copy",
    { srcConnId: "c1", srcPath: "/a", dstConnId: "c2", dstPath: "/b", transferId: "tr", resume: false },
  ],
  ["sftpDragPrepare", ["batch", ["file"]], "sftp_drag_prepare", { id: "batch", names: ["file"] }],
  ["sftpDragStart", ["batch", ["file"]], "sftp_drag_start", { id: "batch", names: ["file"] }],
  ["dragOutStart", ["batch", ["file"]], "drag_out_start", { id: "batch", names: ["file"] }],
  ["dragOutDirect", [], "drag_out_direct", {}],
  ["dragOutReady", ["batch", [{ path: ["file"], dir: false, size: 3 }]], "drag_out_ready", { id: "batch", entries: [{ path: ["file"], dir: false, size: 3 }] }],
  ["dragOutDone", ["batch", true], "drag_out_done", { id: "batch", ok: true }],
  ["transferCancel", ["tr"], "transfer_cancel", { transferId: "tr" }],
  ["transferPause", ["tr"], "transfer_pause", { transferId: "tr" }],
  ["transferDiscard", ["tr"], "transfer_discard", { transferId: "tr" }],
  ["transferAdopt", ["tr", "c1"], "transfer_adopt", { transferId: "tr", connId: "c1" }],
  ["transferRebindConn", ["c1", "c2"], "transfer_rebind_conn", { oldConnId: "c1", newConnId: "c2" }],
  ["transferSetLimits", [1024, 0], "transfer_set_limits", { downloadBps: 1024, uploadBps: 0 }],
  ["forwardStart", ["c1", spec], "forward_start", { connId: "c1", spec }],
  ["forwardStop", ["f1"], "forward_stop", { forwardId: "f1" }],
  ["forwardList", [], "forward_list", {}],
  ["sshConfigHosts", [], "ssh_config_hosts", {}],
  ["importFilezilla", [], "import_filezilla", { path: null }],
  ["importFilezilla", ["/tmp/sitemanager.xml"], "import_filezilla", { path: "/tmp/sitemanager.xml" }],
  ["importMobaxterm", [null, "mp"], "import_mobaxterm", { path: null, masterPassword: "mp" }],
  ["importMobaxterm", ["/tmp/moba.mxtsessions"],"import_mobaxterm", { path: "/tmp/moba.mxtsessions", masterPassword: null }],
  ["importMobaxterm", ["/tmp/MobaXterm.ini", "mp"], "import_mobaxterm", { path: "/tmp/MobaXterm.ini", masterPassword: "mp" }],
  ["importPutty", ["/tmp/putty.reg"], "import_putty", { path: "/tmp/putty.reg" }],
  ["importWinscp", ["/tmp/WinSCP.ini"], "import_winscp", { path: "/tmp/WinSCP.ini" }],
  ["ftpConnect", [ftpReq], "ftp_connect", { req: ftpReq }],
  ["ftpTrustCert", ["h", 990, "AB:CD"], "ftp_trust_cert", { host: "h", port: 990, fingerprint: "AB:CD" }],
  ["ftpDisconnect", ["f1"], "ftp_disconnect", { connId: "f1" }],
  ["rdpTrustCert", ["h", 3389, "AB:CD"], "rdp_trust_cert", { host: "h", port: 3389, fingerprint: "AB:CD" }],
  ["ftpHome", ["f1"], "ftp_home", { connId: "f1" }],
  ["ftpList", ["f1", "/"], "ftp_list", { connId: "f1", path: "/" }],
  ["ftpMkdir", ["f1", "/d"], "ftp_mkdir", { connId: "f1", path: "/d" }],
  ["ftpRename", ["f1", "/a", "/b"], "ftp_rename", { connId: "f1", from: "/a", to: "/b" }],
  ["ftpRemove", ["f1", "/d", true], "ftp_remove", { connId: "f1", path: "/d", recursive: true }],
  ["ftpReadText", ["f1", "/f.txt"], "ftp_read_text", { connId: "f1", path: "/f.txt" }],
  ["ftpReadBytes", ["f1", "/img.png"], "ftp_read_bytes", { connId: "f1", path: "/img.png" }],
  ["ftpWriteText", ["f1", "/f.txt", "x"], "ftp_write_text", { connId: "f1", path: "/f.txt", content: "x" }],
  ["ftpDownload", ["f1", "/r", "/l", "tr"], "ftp_download", { connId: "f1", remotePath: "/r", localPath: "/l", transferId: "tr", policy: "overwrite", resume: false }],
  ["ftpDownload", ["f1", "/r", "/l", "tr", "newer", true], "ftp_download", { connId: "f1", remotePath: "/r", localPath: "/l", transferId: "tr", policy: "newer", resume: true }],
  ["ftpDownload", ["f1", "/r", "/l", "tr", "skip", false, 4], "ftp_download", { connId: "f1", remotePath: "/r", localPath: "/l", transferId: "tr", policy: "skip", resume: false, parallel: 4 }],
  ["ftpUpload", ["f1", "/l", "/r", "tr"], "ftp_upload", { connId: "f1", localPath: "/l", remotePath: "/r", transferId: "tr", policy: "overwrite", resume: false }],
  ["ftpUpload", ["f1", "/l", "/r", "tr", "skip", true], "ftp_upload", { connId: "f1", localPath: "/l", remotePath: "/r", transferId: "tr", policy: "skip", resume: true }],
  ["ftpTransferCancel", ["tr"], "ftp_transfer_cancel", { transferId: "tr" }],
  ["ftpTransferPause", ["tr"], "ftp_transfer_pause", { transferId: "tr" }],
  ["ftpChmod", ["f1", "/f", 0o644], "ftp_chmod", { connId: "f1", path: "/f", mode: 0o644 }],
  ["s3Connect", [s3Req], "s3_connect", { req: s3Req }],
  ["s3Disconnect", ["s1"], "s3_disconnect", { connId: "s1" }],
  ["s3Home", ["s1"], "s3_home", { connId: "s1" }],
  ["s3List", ["s1", "/"], "s3_list", { connId: "s1", path: "/" }],
  ["s3Mkdir", ["s1", "/dir"], "s3_mkdir", { connId: "s1", path: "/dir" }],
  ["s3Delete", ["s1", "/dir", true], "s3_delete", { connId: "s1", path: "/dir", isDir: true }],
  ["s3Rename", ["s1", "/a", "/b", false], "s3_rename", { connId: "s1", from: "/a", to: "/b", isDir: false }],
  ["s3ReadText", ["s1", "/f.txt"], "s3_read_text", { connId: "s1", path: "/f.txt" }],
  ["s3ReadBytes", ["s1", "/img.png"], "s3_read_bytes", { connId: "s1", path: "/img.png" }],
  ["s3WriteText", ["s1", "/f.txt", "hi"], "s3_write_text", { connId: "s1", path: "/f.txt", content: "hi" }],
  ["s3Download", ["s1", "/r", "/l", "tr"], "s3_download", { connId: "s1", remotePath: "/r", localPath: "/l", transferId: "tr" }],
  ["s3Upload", ["s1", "/l", "/r", "tr"], "s3_upload", { connId: "s1", localPath: "/l", remotePath: "/r", transferId: "tr" }],
  ["webdavConnect", [webdavReq], "webdav_connect", { req: webdavReq }],
  ["webdavDisconnect", ["w1"], "webdav_disconnect", { connId: "w1" }],
  ["webdavHome", ["w1"], "webdav_home", { connId: "w1" }],
  ["fsUploadSize", [["/tmp"]], "fs_upload_size", { paths: ["/tmp"] }],
  ["sftpAvailable", ["c1", "/"], "sftp_available", { connId: "c1", path: "/" }],
  ["webdavList", ["w1", "/"], "webdav_list", { connId: "w1", path: "/" }],
  ["webdavQuota", ["w1", "/"], "webdav_quota", { connId: "w1", path: "/" }],
  ["webdavMkdir", ["w1", "/dir"], "webdav_mkdir", { connId: "w1", path: "/dir" }],
  ["webdavDelete", ["w1", "/dir", true], "webdav_delete", { connId: "w1", path: "/dir", isDir: true }],
  ["webdavRename", ["w1", "/a", "/b", false], "webdav_rename", { connId: "w1", from: "/a", to: "/b", isDir: false }],
  ["webdavReadText", ["w1", "/f.txt"], "webdav_read_text", { connId: "w1", path: "/f.txt" }],
  ["webdavReadBytes", ["w1", "/img.png"], "webdav_read_bytes", { connId: "w1", path: "/img.png" }],
  ["webdavWriteText", ["w1", "/f.txt", "hi"], "webdav_write_text", { connId: "w1", path: "/f.txt", content: "hi" }],
  ["webdavDownload", ["w1", "/r", "/l", "tr"], "webdav_download", { connId: "w1", remotePath: "/r", localPath: "/l", transferId: "tr" }],
  ["webdavUploadLeft", ["w1", "/r", "tr"], "webdav_upload_left", { connId: "w1", remotePath: "/r", transferId: "tr" }],
  ["webdavUpload", ["w1", "/l", "/r", "tr"], "webdav_upload", { connId: "w1", localPath: "/l", remotePath: "/r", transferId: "tr" }],
  ["sshKeygen", ["id_xaxa"], "ssh_keygen", { name: "id_xaxa", keyType: "ed25519", passphrase: null }],
  ["sshKeygen", ["id_rsa", "pw", "rsa-4096"], "ssh_keygen", { name: "id_rsa", keyType: "rsa-4096", passphrase: "pw" }],
  ["sshCopyId", ["c1", "~/.ssh/id_xaxa.pub"], "ssh_copy_id", { connId: "c1", pubKeyPath: "~/.ssh/id_xaxa.pub" }],
  ["serialPorts", [], "serial_ports", {}],
  ["openExternalUrl", ["https://example.com"], "open_external_url", { url: "https://example.com" }],
  ["launchTake", [], "launch_take", {}],
  ["sftpReadBytes", ["c1", "/img.png"], "sftp_read_bytes", { connId: "c1", path: "/img.png" }],
  ["sshChecksum", ["c1", "/srv/a", "/tmp/a"], "ssh_checksum", { connId: "c1", remotePath: "/srv/a", localPath: "/tmp/a" }],
  ["ftpChecksum", ["c1", "/srv/a", "/tmp/a"], "ftp_checksum", { connId: "c1", remotePath: "/srv/a", localPath: "/tmp/a" }],
  ["sshShellList", ["c1", null], "ssh_shell_list", { connId: "c1", dir: null }],
  ["sshRemoteFind", ["c1", "/srv", "nginx"], "ssh_remote_find", { connId: "c1", dir: "/srv", query: "nginx" }],
  ["sshRemoteArchive", ["c1", "/srv", ["a", "b"], "out.tar.gz"], "ssh_remote_archive", { connId: "c1", dir: "/srv", names: ["a", "b"], archiveName: "out.tar.gz" }],
  ["sshRemoteExtract", ["c1", "/srv/out.tar.gz", "/srv"], "ssh_remote_extract", { connId: "c1", archivePath: "/srv/out.tar.gz", destDir: "/srv" }],
  ["localStats", [["t1"]], "local_stats", { termIds: ["t1"] }],
  ["sshStats", ["c1", true], "ssh_stats", { connId: "c1", ports: true }],
  ["sshListContainers", ["c1"], "ssh_list_containers", { connId: "c1" }],
  ["sshListServices", ["c1"], "ssh_list_services", { connId: "c1" }],
  ["vncDisconnect", ["v1"], "vnc_disconnect", { connId: "v1" }],
  ["vncPointer", ["v1", 100, 200, 1], "vnc_pointer", { connId: "v1", x: 100, y: 200, buttons: 1 }],
  ["vncKey", ["v1", 0xff0d, true], "vnc_key", { connId: "v1", keysym: 0xff0d, down: true }],
  ["vncTypeKeys", ["v1", [0x61, 0xff0d]], "vnc_type_keys", { connId: "v1", keysyms: [0x61, 0xff0d] }],
  ["vncTrustCert", ["test", 5900, "fp"], "vnc_trust_cert", { host: "test", port: 5900, fingerprint: "fp" }],
  ["vncClipboard", ["v1", "hello"], "vnc_clipboard", { connId: "v1", text: "hello" }],
  ["vncResize", ["v1", 800, 600], "vnc_resize", { connId: "v1", width: 800, height: 600 }],
  ["vncRequestRefresh", ["v1", true], "vnc_request_refresh", { connId: "v1", full: true, lossless: false }],
  ["vncRequestRefresh", ["v1", true, true], "vnc_request_refresh", { connId: "v1", full: true, lossless: true }],
  ["vncSetOutputVisible", ["v1", false], "vnc_set_output_visible", { connId: "v1", visible: false }],
  ["vncSyncOsClipboard", ["v1"], "vnc_sync_os_clipboard", { connId: "v1" }],
  ["vncSetClipboard", ["v1", false], "vnc_set_clipboard", { connId: "v1", enabled: false }],
  ["vncSetViewOnly", ["v1", true], "vnc_set_view_only", { connId: "v1", viewOnly: true }],
  ["vncSetQuality", ["v1", "lossless"], "vnc_set_quality", { connId: "v1", quality: "lossless" }],
  ["vncSetQuality", ["v1", null], "vnc_set_quality", { connId: "v1", quality: null }],
  ["rdpDisconnect", ["r1"], "rdp_disconnect", { connId: "r1" }],
  ["rdpPointer", ["r1", 100, 200, 1, 0], "rdp_pointer", { connId: "r1", x: 100, y: 200, buttons: 1, wheelDelta: 0 }],
  ["rdpPointer", ["r1", 100, 200, 1, 0, -120], "rdp_pointer", { connId: "r1", x: 100, y: 200, buttons: 1, wheelDelta: 0, wheelX: -120 }],
  ["rdpKey", ["r1", 0x1c, false, true], "rdp_key", { connId: "r1", scancode: 0x1c, extended: false, down: true }],
  ["rdpUnicodeKey", ["r1", "ş", true], "rdp_unicode_key", { connId: "r1", ch: "ş", down: true }],
  ["rdpTypeText", ["r1", "hello"], "rdp_type_text", { connId: "r1", text: "hello" }],
  ["rdpTypeStoredSecret", ["r1", "p5", "win.example.com", 3389, "Administrator"], "rdp_type_stored_secret", { connId: "r1", profileId: "p5", host: "win.example.com", port: 3389, username: "Administrator" }],
  ["rdpLockAndDisconnect", ["r1"], "rdp_lock_and_disconnect", { connId: "r1" }],
  ["rdpSyncLocks", ["r1", false, true, false], "rdp_sync_locks", { connId: "r1", scrollLock: false, numLock: true, capsLock: false }],
  ["rdpReleaseAll", ["r1"], "rdp_release_all", { connId: "r1" }],
  ["rdpResize", ["r1", 1920, 1080], "rdp_resize", { connId: "r1", width: 1920, height: 1080 }],
  ["rdpResize", ["r1", 1920, 1080, 150], "rdp_resize", { connId: "r1", width: 1920, height: 1080, scaleFactor: 150 }],
  ["rdpSetMonitors", ["r1", rdpMonitors], "rdp_set_monitors", { connId: "r1", monitors: rdpMonitors }],
  ["rdpClipboardSend", ["r1", "copied"], "rdp_clipboard_send", { connId: "r1", text: "copied" }],
  ["rdpSetClipboard", ["r1", true], "rdp_set_clipboard", { connId: "r1", enabled: true }],
  ["rdpSetAudioMuted", ["r1", true], "rdp_set_audio_muted", { connId: "r1", muted: true }],
  ["rdpSetViewOnly", ["r1", true], "rdp_set_view_only", { connId: "r1", viewOnly: true }],
  ["rdpRepaint", ["r1"], "rdp_repaint", { connId: "r1" }],
  ["rdpSetOutputVisible", ["r1", false], "rdp_set_output_visible", { connId: "r1", visible: false }],
  ["rdpEmbeddedEngine", [], "rdp_embedded_engine", {}],
  ["rdpWsAttach", ["r1"], "rdp_ws_attach", { connId: "r1" }],
  ["rdpRemoveMirror", ["r1", "m1"], "rdp_remove_mirror", { connId: "r1", mirrorId: "m1" }],
  ["rdpRepaintMirror", ["r1", "m1"], "rdp_repaint_mirror", { connId: "r1", mirrorId: "m1" }],
  ["rdpSetMainRegion", ["r1", { x: 0, y: 0, w: 1920, h: 1080 }], "rdp_set_main_region", { connId: "r1", region: { x: 0, y: 0, w: 1920, h: 1080 } }],
  ["desktopListMonitors", [], "desktop_list_monitors", {}],
  ["desktopFullscreenMonitor", [1], "desktop_fullscreen_monitor", { monitorIndex: 1 }],
  ["desktopOpenMonitorWindow", [monitorWinOpts], "desktop_open_monitor_window", monitorWinOpts],
  ["desktopCloseMonitorWindows", ["r1"], "desktop_close_monitor_windows", { connId: "r1" }],
  ["desktopSetKeyboardGrab", [true], "desktop_set_keyboard_grab", { grab: true }],
  ["desktopClipboardRead", [], "desktop_clipboard_read", {}],
  ["desktopClipboardReadImage", [], "desktop_clipboard_read_image", {}],
  ["desktopClipboardWrite", ["copied"], "desktop_clipboard_write", { text: "copied" }],
  ["desktopClipboardWritePng", ["iVBORw0="], "desktop_clipboard_write_png", { dataBase64: "iVBORw0=" }],
  ["desktopResolveCapturePath", ["screenshot", "shot.png"], "desktop_resolve_capture_path", { kind: "screenshot", filename: "shot.png" }],
  ["desktopResolveCapturePath", ["recording", "rec.mp4", "/custom"], "desktop_resolve_capture_path", { kind: "recording", filename: "rec.mp4", customDir: "/custom" }],
  ["desktopSaveBytes", ["/tmp/a.png", "iVBORw0="], "desktop_save_bytes", { path: "/tmp/a.png", dataBase64: "iVBORw0=" }],
  ["desktopRecordOpen", ["/tmp/a.webm"], "desktop_record_open", { path: "/tmp/a.webm" }],
  ["desktopRecordWrite", ["id1", imageBytes], "desktop_record_write", imageBytes],
  ["desktopRecordClose", ["id1"], "desktop_record_close", { id: "id1" }],
  ["rdpSyncOsClipboard", ["r1"], "rdp_sync_os_clipboard", { connId: "r1" }],
  ["rdpRecordStart", ["r1", "/tmp/a.mp4"], "rdp_record_start", { connId: "r1", path: "/tmp/a.mp4" }],
  ["rdpRecordStop", ["r1"], "rdp_record_stop", { connId: "r1" }],
  ["wolWake", ["AA:BB:CC:DD:EE:FF"], "wol_wake", { mac: "AA:BB:CC:DD:EE:FF" }],
  ["wolWake", ["AA:BB:CC:DD:EE:FF", "192.168.1.255", 9], "wol_wake", { mac: "AA:BB:CC:DD:EE:FF", broadcast: "192.168.1.255", port: 9 }],
  ["rdpNativeAvailable", [], "rdp_native_available", {}],
  ["rdpNativeLaunch", [rdpNativeReq], "rdp_native_launch", { req: rdpNativeReq }],
  ["externalEditOpen", ["c1", "/f", null], "external_edit_open", { connId: "c1", remotePath: "/f", editor: null }],
  ["externalEditOpen", ["c1", "/f", null, true], "external_edit_open", { connId: "c1", remotePath: "/f", editor: null, review: true }],
  ["externalEditPreview", ["e1"], "external_edit_preview", { editId: "e1" }],
  ["externalEditSaveReview", ["e1", "draft"], "external_edit_save_review", { editId: "e1", draft: "draft" }],
  ["externalEditOverwrite", ["e1"], "external_edit_overwrite", { editId: "e1" }],
  ["externalEditStop", ["e1"], "external_edit_stop", { editId: "e1" }],
  ["localTermCwd", [["t1", "t2"]], "local_term_cwd", { termIds: ["t1", "t2"] }],
  ["localDetectAgents", [["opencode", "omp"]], "local_detect_agents", { binaries: ["opencode", "omp"] }],
  ["localTermFgProc", [["t1"]], "local_term_fg_proc", { termIds: ["t1"] }],
  ["fsOpenPath", [{ path: "/tmp/a", cwd: "/tmp", distro: null, revealOnly: false }], "fs_open_path", { path: "/tmp/a", cwd: "/tmp", distro: null, revealOnly: false }],
  ["fsStatPaths", [["./a"], "/tmp", null], "fs_stat_paths", { paths: ["./a"], cwd: "/tmp", distro: null }],
  ["brokerStatus", [], "broker_status", {}],
  ["brokerSetEnabled", [true], "broker_set_enabled", { enabled: true }],
  ["brokerSetPolicy", ["read-only", true], "broker_set_policy", { defaultPolicy: "read-only", jitAsk: true }],
  ["brokerApprove", ["req-1", "allow-once"], "broker_approve", { requestId: "req-1", decision: "allow-once" }],
  ["brokerKillAll", [], "broker_kill_all", {}],
  ["brokerRevokeLease", ["p1"], "broker_revoke_lease", { profileId: "p1" }],
  ["brokerMcpConfig", [], "broker_mcp_config", {}],
  ["localPortsSupported", [], "local_ports_supported", {}],
  ["gitBranches", ["/repo", "Ubuntu"], "git_branches", { path: "/repo", distro: "Ubuntu" }],
  ["gitCheckout", ["/repo", null, "feat/x", true], "git_checkout", { path: "/repo", distro: null, branch: "feat/x", create: true }],
  ["gitStage", ["/repo", null, ["a.ts"]], "git_stage", { path: "/repo", distro: null, files: ["a.ts"] }],
  ["gitUnstage", ["/repo", null, ["a.ts"]], "git_unstage", { path: "/repo", distro: null, files: ["a.ts"] }],
  ["gitDiscard", ["/repo", null, "a.ts", false], "git_discard", { path: "/repo", distro: null, file: "a.ts", untracked: false, orig: null }],
  ["gitCommit", ["/repo", null, "feat: test"], "git_commit", { path: "/repo", distro: null, message: "feat: test" }],
  ["gitSync", ["/repo", null, "fetch"], "git_sync", { path: "/repo", distro: null, op: "fetch" }],
  ["gitWatchRepos", [[{ root: "/repo", distro: null }]], "git_watch_repos", { repos: [{ root: "/repo", distro: null }] }],
];

describe("api wrappers", () => {
  it("the table covers all functions", () => {
    const tested = new Set([...cases.map((c) => c[0]), "localOpen", "sshOpenShell", "serialOpen", "telnetOpen", "termAttach", "vncConnect", "vncAttach", "rdpConnect", "rdpAttach", "rdpAddMirror"]);
    expect(Object.keys(api).filter((k) => !tested.has(k as keyof typeof api))).toEqual([]);
  });

  it.each(cases)("%s → %s", async (fn, args, cmd, expected) => {
    io.handlers[cmd] = () => "response";
    const res = await (api[fn] as (...a: unknown[]) => Promise<unknown>)(...args);
    expect(io.calls).toEqual([{ cmd, args: expected }]);
    expect(res).toBe("response");
  });

  it("the Rust error text arrives unchanged as the rejected promise", async () => {
    io.handlers.vault_unlock = () => Promise.reject("Wrong master password");
    await expect(api.vaultUnlock("x")).rejects.toBe("Wrong master password");
  });
});

describe("terminal writes", () => {
  let id = "";
  let n = 0;
  let answers: ReturnType<typeof deferred<void>>[] = [];
  const sent = () => io.calls.filter((c) => c.cmd.startsWith("term_write")).map((c) => c.args.data);
  beforeEach(() => {
    id = `order-${n++}`;
    answers = [];
    io.handlers.term_write = io.handlers.term_write_raw = () => {
      answers.push(deferred<void>());
      return answers[answers.length - 1].promise;
    };
  });
  afterEach(() => vi.useRealTimers());

  it("keys arrive in order when the requests overtake each other", async () => {
    // Each request takes less time than the one before it, so requests sent together arrive in reverse
    vi.useFakeTimers();
    let shell = "";
    let delay = 100;
    io.handlers.term_write = (a) =>
      new Promise<void>((done) => setTimeout(() => { shell += a.data; done(); }, (delay -= 5)));
    const text = "printf 'win-ssh'";
    const all = Promise.all([...text].map((key) => api.termWrite(id, key)));
    await vi.advanceTimersByTimeAsync(1000);
    await all;
    expect(shell).toBe(text);
  });

  it("the first key goes out at once; the keys behind it are joined, also after an answer", async () => {
    void api.termWrite(id, "a");
    expect(sent()).toEqual(["a"]);
    void api.termWrite(id, "b");
    void api.termWrite(id, "c");
    await settle();
    expect(sent()).toEqual(["a"]);
    answers[0].resolve();
    await settle();
    expect(sent()).toEqual(["a", "bc"]);
    answers[1].resolve();
    await settle();
    void api.termWrite(id, "d");
    expect(sent()).toEqual(["a", "bc", "d"]);
  });

  it("text, raw bytes and Ctrl+C keep their order; Ctrl+C is not joined", async () => {
    io.handlers.term_write = io.handlers.term_write_raw = () => undefined;
    await Promise.all([
      api.termWrite(id, "a"), api.termWrite(id, "b"), api.termWriteRaw(id, [1]), api.termWriteRaw(id, [2]),
      api.termWrite(id, "c"), api.termWrite(id, "\x03"), api.termWrite(id, "d"),
    ]);
    expect(sent()).toEqual(["a", "b", [1, 2], "c", "\x03", "d"]);
  });

  it("another terminal does not wait", () => {
    void api.termWrite(id, "a");
    void api.termWrite(`${id}-other`, "b");
    expect(sent()).toEqual(["a", "b"]);
  });

  it("each caller gets the result of its own write, and a failed write does not stop the next", async () => {
    const results = Promise.allSettled([api.termWrite(id, "a"), api.termWrite(id, "b"), api.termWriteRaw(id, [1])]);
    answers[0].reject("err.term.busy");
    await settle();
    answers[1].reject("err.term.closed");
    await settle();
    answers[2].resolve();
    expect((await results).map((r) => (r.status === "rejected" ? r.reason : "ok"))).toEqual(["err.term.busy", "err.term.closed", "ok"]);
  });

  it("a write without an answer holds the next one for 2 s; its late answer sends nothing early", async () => {
    vi.useFakeTimers();
    void api.termWrite(id, "a");
    void api.termWrite(id, "b");
    await vi.advanceTimersByTimeAsync(1999);
    expect(sent()).toEqual(["a"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent()).toEqual(["a", "b"]);
    void api.termWrite(id, "c");
    answers[0].resolve();
    await settle();
    expect(sent()).toEqual(["a", "b"]);
    answers[1].resolve();
    await settle();
    expect(sent()).toEqual(["a", "b", "c"]);
  });

  it("closing the terminal drops what waits", async () => {
    void api.termWrite(id, "a");
    const waiting = api.termWrite(id, "rm");
    void api.termClose(id);
    await expect(waiting).rejects.toBe("err.term.closed");
    answers[0].resolve();
    await settle();
    expect(sent()).toEqual(["a"]);
  });
});

describe("remote desktop input", () => {
  let id = "";
  let n = 0;
  /** The commands sent and, unless a test answers itself, their open answers */
  let answers: ReturnType<typeof deferred<void>>[] = [];
  const sent = () => io.calls.map(({ cmd, args: { connId: _, ...args } }) => [cmd, ...Object.values(args)]);
  const answerAll = async () => {
    for (let i = 0; i < answers.length; i++) {
      answers[i].resolve();
      await settle();
    }
  };
  const COMMANDS = [
    "vnc_key", "vnc_pointer", "vnc_disconnect", "vnc_set_view_only", "rdp_key", "rdp_unicode_key", "rdp_pointer",
    "rdp_release_all", "rdp_disconnect", "rdp_lock_and_disconnect", "rdp_set_view_only", "rdp_type_text",
  ];
  beforeEach(() => {
    id = `desk-${n++}`;
    answers = [];
    for (const cmd of COMMANDS) {
      io.handlers[cmd] = () => {
        answers.push(deferred<void>());
        return answers[answers.length - 1].promise;
      };
    }
  });
  afterEach(() => vi.useRealTimers());

  it("no key stays held and Ctrl+click stays whole when the requests overtake each other", async () => {
    vi.useFakeTimers();
    const server: string[] = [];
    let delay = 100;
    for (const cmd of ["vnc_key", "vnc_pointer"]) {
      io.handlers[cmd] = (a) =>
        new Promise<void>((done) => setTimeout(() => {
          server.push(cmd === "vnc_key" ? `${a.keysym}${a.down ? "+" : "-"}` : `b${a.buttons}`);
          done();
        }, (delay -= 10)));
    }
    const all = Promise.all([
      api.vncKey(id, 1, true), api.vncPointer(id, 5, 5, 1), api.vncPointer(id, 5, 5, 0), api.vncKey(id, 1, false),
    ]);
    await vi.advanceTimersByTimeAsync(1000);
    await all;
    expect(server).toEqual(["1+", "b1", "b0", "1-"]);
  });

  it("the first event goes out at once; of the waiting moves only the latest, a press stays where it was made", async () => {
    void api.vncPointer(id, 1, 1, 0);
    expect(sent()).toEqual([["vnc_pointer", 1, 1, 0]]);
    void api.vncPointer(id, 2, 2, 0);
    void api.vncPointer(id, 3, 3, 0);
    void api.vncPointer(id, 4, 4, 1); // press
    void api.vncPointer(id, 5, 5, 1);
    void api.vncPointer(id, 6, 6, 1);
    void api.vncPointer(id, 7, 7, 0); // release
    void api.vncPointer(id, 8, 8, 0);
    await answerAll();
    expect(sent().map(([, x, , buttons]) => [x, buttons])).toEqual([[1, 0], [3, 0], [4, 1], [6, 1], [7, 0], [8, 0]]);
  });

  it("wheel steps are all sent, and a key between two moves keeps both", async () => {
    void api.rdpPointer(id, 1, 1, 0, 0);
    void api.rdpPointer(id, 2, 2, 0, 120);
    void api.rdpPointer(id, 2, 2, 0, 120);
    void api.rdpPointer(id, 2, 2, 0, 0, 120);
    void api.rdpPointer(id, 3, 3, 0, 0);
    void api.rdpKey(id, 29, false, true);
    void api.rdpPointer(id, 4, 4, 0, 0);
    await answerAll();
    expect(sent()).toEqual([
      ["rdp_pointer", 1, 1, 0, 0], ["rdp_pointer", 2, 2, 0, 120], ["rdp_pointer", 2, 2, 0, 120], ["rdp_pointer", 2, 2, 0, 0, 120],
      ["rdp_pointer", 3, 3, 0, 0], ["rdp_key", 29, false, true], ["rdp_pointer", 4, 4, 0, 0],
    ]);
  });

  it("after a button state it does not know, the first move is kept as a possible press", async () => {
    void api.vncKey(id, 1, true);
    void api.vncPointer(id, 1, 1, 1);
    void api.vncPointer(id, 2, 2, 1);
    void api.vncPointer(id, 3, 3, 1);
    await answerAll();
    expect(sent().slice(1).map(([, x]) => x)).toEqual([1, 3]);
  });

  it("a missing answer holds the input for 2 s only", async () => {
    vi.useFakeTimers();
    void api.rdpKey(id, 30, false, true);
    void api.rdpKey(id, 30, false, false);
    await vi.advanceTimersByTimeAsync(1999);
    expect(sent()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent()).toHaveLength(2);
  });

  it("view-only and lock wait for the releases before them: the backend would drop those", async () => {
    void api.vncKey(id, 1, true);
    void api.vncKey(id, 1, false);
    void api.vncSetViewOnly(id, true);
    await answerAll();
    expect(sent().map(([cmd]) => cmd)).toEqual(["vnc_key", "vnc_key", "vnc_set_view_only"]);
    io.calls.length = 0;
    void api.rdpKey(`${id}-rdp`, 1, false, true);
    void api.rdpKey(`${id}-rdp`, 1, false, false);
    void api.rdpLockAndDisconnect(`${id}-rdp`);
    await answerAll();
    expect(sent().map(([cmd]) => cmd)).toEqual(["rdp_key", "rdp_key", "rdp_lock_and_disconnect"]);
  });

  it("disconnect drops what waits but sends the releases first", async () => {
    void api.rdpKey(id, 1, false, true);
    const typed = api.rdpTypeText(id, "secret");
    const down = api.rdpKey(id, 2, false, true);
    const wheel = api.rdpPointer(id, 1, 1, 0, 120);
    const dropped = Promise.allSettled([typed, down, wheel]);
    void api.rdpPointer(id, 1, 1, 0, 0);
    void api.rdpKey(id, 1, false, false);
    void api.rdpUnicodeKey(id, "x", false);
    void api.rdpReleaseAll(id);
    void api.rdpDisconnect(id);
    expect((await dropped).map((r) => r.status === "rejected" && r.reason)).toEqual(Array(3).fill("err.rdp.closed"));
    await answerAll();
    expect(sent()).toEqual([
      ["rdp_key", 1, false, true], ["rdp_pointer", 1, 1, 0, 0], ["rdp_key", 1, false, false],
      ["rdp_unicode_key", "x", false], ["rdp_release_all"], ["rdp_disconnect"],
    ]);
  });

  it("an idle connection disconnects at once", () => {
    void api.vncDisconnect(id);
    expect(sent()).toEqual([["vnc_disconnect"]]);
  });
});

describe("terminal output channel", () => {
  type Internals = { runCallback: (id: number, data: unknown) => void };
  const internals = () => (window as unknown as { __TAURI_INTERNALS__: Internals }).__TAURI_INTERNALS__;

  it.each([
    ["localOpen", (cb: (b: Uint8Array) => void) => api.localOpen("/bin/zsh", "/tmp", 80, 24, cb), "local_open", { shell: "/bin/zsh", cwd: "/tmp", cols: 80, rows: 24 }],
    ["sshOpenShell", (cb: (b: Uint8Array) => void) => api.sshOpenShell("c1", 120, 40, cb), "ssh_open_shell", { connId: "c1", cols: 120, rows: 40 }],
    [
      "serialOpen",
      (cb: (b: Uint8Array) => void) =>
        api.serialOpen({ port: "/dev/ttyUSB0", baud: 115200, dataBits: 7, parity: "odd", stopBits: 2, flowControl: "software", profileId: "p", view: SERIAL_VIEW_DEFAULTS }, cb),
      "serial_open",
      { port: "/dev/ttyUSB0", baud: 115200, settings: { dataBits: 7, parity: "odd", stopBits: 2, flowControl: "software" } },
    ],
    ["termAttach", (cb: (b: Uint8Array) => void) => api.termAttach("t9", cb), "term_attach", { termId: "t9" }],
    ["telnetOpen", (cb: (b: Uint8Array) => void) => api.telnetOpen("switch.example", 23, 80, 24, cb), "telnet_open", { host: "switch.example", port: 23, screen: { cols: 80, rows: 24 } }],
    [
      "telnetOpen (auto log)",
      (cb: (b: Uint8Array) => void) =>
        api.telnetOpen("switch.example", 23, 80, 24, cb, { name: "sw", dir: "", plain: true, timestamps: true, utcOffsetMin: 180 }),
      "telnet_open",
      { host: "switch.example", port: 23, screen: { cols: 80, rows: 24 }, log: { name: "sw", dir: "", plain: true, timestamps: true, utcOffsetMin: 180 } },
    ],
  ] as const)("%s: arguments and ArrayBuffer → Uint8Array delivery (in order)", async (_, open, cmd, expected) => {
    io.handlers[cmd] = () => "t1";
    const got: number[][] = [];
    expect(await open((b) => got.push([...b]))).toBe("t1");
    const [call] = io.calls;
    expect(call.cmd).toBe(cmd);
    const { onData, ...rest } = call.args;
    expect(rest).toEqual(expected);
    expect(onData).toBeInstanceOf(Channel);
    const id = (onData as Channel<ArrayBuffer>).id;
    // Rust's channel sends with a sequence number; an earlier message arriving late is waited for
    internals().runCallback(id, { index: 1, message: new Uint8Array([3]).buffer });
    expect(got).toEqual([]);
    internals().runCallback(id, { index: 0, message: new Uint8Array([1, 2]).buffer });
    expect(got).toEqual([[1, 2], [3]]);
  });

  it("vncConnect: arguments and binary onFrame Channel<ArrayBuffer> delivery", async () => {
    io.handlers.vnc_connect = () => ({ status: "connected", connId: "v1", width: 1280, height: 720, name: "Desktop" });
    const frames: number[][] = [];
    const waiting: (() => void)[] = [];
    const res = await api.vncConnect(vncReq, (b, drawn) => {
      if (b.byteLength < 100) frames.push([...b]);
      waiting.push(drawn);
    });
    expect(res).toEqual({ status: "connected", connId: "v1", width: 1280, height: 720, name: "Desktop" });
    const [call] = io.calls;
    expect(call.cmd).toBe("vnc_connect");
    const { onFrame, ...rest } = call.args;
    expect(rest).toEqual({ req: vncReq });
    expect(onFrame).toBeInstanceOf(Channel);
    const id = (onFrame as Channel<ArrayBuffer>).id;
    internals().runCallback(id, { index: 0, message: new Uint8Array([3, 0, 5, 208, 2]).buffer });
    expect(frames).toEqual([[3, 0, 5, 208, 2]]);
    // The backend waits for these reports before it queues more frames: they count what was drawn, not what arrived.
    const chunk = new Uint8Array(3 * 1024 * 1024).buffer;
    internals().runCallback(id, { index: 1, message: chunk });
    internals().runCallback(id, { index: 2, message: chunk });
    waiting[0]();
    waiting[1]();
    expect(io.calls).toHaveLength(1);
    waiting[2]();
    expect(io.calls.slice(1).map((c) => [c.cmd, c.args])).toEqual([["vnc_ack", { connId: "v1", bytes: 6 * 1024 * 1024 + 5 }]]);
    // Frames packed into one message arrive one by one; a JPEG tile counts as its 1024x1024 pixels.
    frames.length = 0;
    const jpeg = [8, 0, 0, 0, 0, 0, 4, 0, 4, 0xff];
    const pack = [10, 5, 0, 0, 0, 3, 1, 0, 1, 0, jpeg.length, 0, 0, 0, ...jpeg];
    internals().runCallback(id, { index: 3, message: new Uint8Array(pack).buffer });
    expect(frames).toEqual([[3, 1, 0, 1, 0], jpeg]);
    waiting[4]();
    expect(io.calls.slice(2).map((c) => c.args)).toEqual([{ connId: "v1", bytes: 4 * 1024 * 1024 }]);
  });

  it("vncConnect: reports frames that arrived before the connection id", async () => {
    io.handlers.vnc_connect = (args) => {
      const id = (args as { onFrame: Channel<ArrayBuffer> }).onFrame.id;
      internals().runCallback(id, { index: 0, message: new Uint8Array(5 * 1024 * 1024).buffer });
      return { status: "connected", connId: "v1", width: 1280, height: 720, name: "Desktop" };
    };
    await api.vncConnect(vncReq, (_, drawn) => drawn());
    // No later frame arrives: at its limit the backend waits for this report.
    expect(io.calls.slice(1).map((c) => [c.cmd, c.args])).toEqual([["vnc_ack", { connId: "v1", bytes: 5 * 1024 * 1024 }]]);
  });

  it("rdpConnect: arguments and binary onFrame Channel<ArrayBuffer> delivery", async () => {
    io.handlers.rdp_connect = () => ({ status: "connected", connId: "r1", width: 1280, height: 720, name: "Windows" });
    const frames: number[][] = [];
    const res = await api.rdpConnect(rdpReq, (b) => frames.push([...b]));
    expect(res).toEqual({ status: "connected", connId: "r1", width: 1280, height: 720, name: "Windows" });
    const [call] = io.calls;
    expect(call.cmd).toBe("rdp_connect");
    const { onFrame, ...rest } = call.args;
    expect(rest).toEqual({ req: rdpReq });
    expect(onFrame).toBeInstanceOf(Channel);
    const id = (onFrame as Channel<ArrayBuffer>).id;
    internals().runCallback(id, { index: 0, message: new Uint8Array([3, 0, 5, 208, 2]).buffer });
    expect(frames).toEqual([[3, 0, 5, 208, 2]]);
  });

  it.each([
    ["vncAttach", (cb: (b: Uint8Array) => void) => api.vncAttach("v1", cb), "vnc_attach", { connId: "v1" }],
    ["rdpAttach", (cb: (b: Uint8Array) => void) => api.rdpAttach("r1", cb), "rdp_attach", { connId: "r1" }],
    ["rdpAddMirror", (cb: (b: Uint8Array) => void) => api.rdpAddMirror("r1", "m1", cb), "rdp_add_mirror", { connId: "r1", mirrorId: "m1" }],
  ] as const)("%s: arguments and binary onFrame Channel<ArrayBuffer> delivery", async (_, attach, cmd, expected) => {
    io.handlers[cmd] = () => undefined;
    const frames: number[][] = [];
    await attach((b) => frames.push([...b]));
    const [call] = io.calls;
    expect(call.cmd).toBe(cmd);
    const { onFrame, ...rest } = call.args;
    expect(rest).toEqual(expected);
    expect(onFrame).toBeInstanceOf(Channel);
    const id = (onFrame as Channel<ArrayBuffer>).id;
    internals().runCallback(id, { index: 0, message: new Uint8Array([3, 0, 5, 208, 2]).buffer });
    expect(frames).toEqual([[3, 0, 5, 208, 2]]);
  });

  it("rdpAddMirror reports what the window drew every 4 MiB", async () => {
    io.handlers.rdp_add_mirror = () => undefined;
    io.handlers.rdp_ack = () => undefined;
    await api.rdpAddMirror("r1", "m1", () => {});
    const id = (io.calls[0].args.onFrame as Channel<ArrayBuffer>).id;
    internals().runCallback(id, { index: 0, message: new ArrayBuffer(3 * 1024 * 1024) });
    expect(io.calls).toHaveLength(1);
    internals().runCallback(id, { index: 1, message: new ArrayBuffer(3 * 1024 * 1024) });
    expect(io.calls.slice(1).map((c) => [c.cmd, c.args])).toEqual([["rdp_ack", { connId: "r1", mirrorId: "m1", bytes: 6 * 1024 * 1024 }]]);
  });
});

describe("desktopRecordWrite", () => {
  it("sends the record id in the header and the chunk in the raw body", async () => {
    const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: (...a: unknown[]) => unknown } }).__TAURI_INTERNALS__;
    const spy = vi.spyOn(internals, "invoke");
    const chunk = new Uint8Array([1, 2, 3]).buffer;
    await api.desktopRecordWrite("id1", chunk);
    expect(spy).toHaveBeenCalledWith("desktop_record_write", chunk, { headers: { "x-record-id": "id1" } });
  });
});

describe("events", () => {
  const payloadEvents = [
    ["term-exit", onTermExit, { termId: "t1", code: 0 }],
    ["term-echo", onTermEcho, { termId: "t1", echo: true }],
    ["ssh-closed", onSshClosed, { connId: "c1", reason: "EOF" }],
    ["ssh-sign", onSshSign, { id: "s1", host: "h", key: "k", fp: "fp" }],
    ["ssh-warning", onSshWarning, { connId: "c1", message: "err.x11.refused" }],
    ["ftp-closed", onFtpClosed, { connId: "c1", reason: "err.sftp.timeout" }],
    ["op-progress", onOpProgress, { id: "op1", done: 4 }],
    ["vnc-clipboard", onVncClipboard, { connId: "v1", text: "copied" }],
    ["vnc-closed", onVncClosed, { connId: "v1", reason: "EOF" }],
    ["vnc-stats", onVncStats, { canResize: true, connId: "v1", fps: 30, wireBytesPerSec: 1000, encoding: "Tight", quality: "high" }],
    ["rdp-native-failed", onRdpNativeFailed, 7],
    ["rdp-closed", onRdpClosed, { connId: "r1", reason: "EOF" }],
    ["rdp-capabilities", onRdpCapabilities, { connId: "r1", clipboard: true, audio: false }],
    ["rdp-monitors-closed", onRdpMonitorsClosed, { connId: "r1" }],
    ["rdp-clipboard", onRdpClipboard, { connId: "r1", text: "hi" }],
    ["rdp-cursor", onRdpCursor, { connId: "r1", kind: "default" }],
    ["rdp-stats", onRdpStats, { connId: "r1", fps: 60, wireBytesPerSec: 2048, codec: "H264" }],
    ["transfer-progress", onTransferProgress, { transferId: "x", done: 1, total: 2, current: "/a" }],
    ["transfer-scan", onTransferScan, { transferId: "x", files: 3 }],
    ["drag-out-fetch", onDragOutFetch, "batch"],
    ["drag-out-end", onDragOutEnd, "batch"],
    ["forward-closed", onForwardClosed, { forwardId: "f1", error: null }],
    ["session-log-error", onSessionLogError, { termId: "t1", message: "disk full" }],
    ["vault-foreign", onVaultForeign, "err.vault.foreign"],
    ["broker-approval-request", onBrokerApproval, { requestId: "req-1", client: "claude", profileId: "p1", profileName: "prod", tool: "exec", detail: "ls", risky: false, jit: false, readOnly: true }],
    ["broker-approval-resolved", onBrokerApprovalResolved, { requestId: "req-1" }],
    ["broker-activity", onBrokerActivity, { id: "a1", at: 1, client: "claude", target: "prod", tool: "exec", summary: "ls", ok: true, durationMs: 12 }],
    ["external-edit", onExternalEdit, { editId: "e", connId: "c", remotePath: "/a", status: "opened", message: null }],
  ] as const;

  const voidEvents = [
    ["vault-locked", onVaultLocked],
    ["vault-conflict", onVaultConflict],
    ["vault-synced", onVaultSynced],
    ["vault-reset", onVaultReset],
    ["vault-unlocked", onVaultUnlocked],
    ["broker-status-changed", onBrokerStatusChanged],
    ["rdp-native-saved", onRdpNativeSaved],
    ["quit-requested", onQuitRequested],
    ["launch-request", onLaunchRequest],
  ] as const;

  it("covers every exported on* event listener", () => {
    const testedFns = new Set<unknown>([
      ...payloadEvents.map(([, fn]) => fn),
      ...voidEvents.map(([, fn]) => fn),
    ]);
    const untested = Object.entries(apiModule)
      .filter(([k, v]) => /^on[A-Z]/.test(k) && typeof v === "function" && !testedFns.has(v))
      .map(([k]) => k);
    expect(untested).toEqual([]);
  });

  it.each(payloadEvents)("%s forwards only the payload; listening can be stopped", async (event, on, payload) => {
    const cb = vi.fn();
    const unlisten = await (on as (cb: (p: unknown) => void) => Promise<() => void>)(cb);
    await io.emit(event, payload);
    expect(cb).toHaveBeenCalledWith(payload);
    unlisten();
    await io.emit(event, payload);
    expect(cb).toHaveBeenCalledOnce();
  });

  it("rdp-native-failed listens only for events sent to this window", async () => {
    const spy = vi.spyOn((window as unknown as { __TAURI_INTERNALS__: { invoke: (...a: unknown[]) => unknown } }).__TAURI_INTERNALS__, "invoke");
    await onRdpNativeFailed(() => {});
    expect(spy).toHaveBeenCalledWith("plugin:event|listen", expect.objectContaining({ target: { kind: "WebviewWindow", label: "main" } }), undefined);
  });

  it.each(voidEvents)("%s is called without arguments; listening can be stopped", async (event, on) => {
    const cb = vi.fn();
    const unlisten = await on(cb);
    await io.emit(event, { unused: 1 });
    expect(cb).toHaveBeenCalledWith();
    unlisten();
    await io.emit(event, { unused: 2 });
    expect(cb).toHaveBeenCalledOnce();
  });
});

describe("profileInput", () => {
  it("drops only the vault flags, so a save keeps stored secrets and AI access fields", () => {
    const p = {
      id: "p1", name: "web", group: "prod", host: "192.0.2.10", port: 22, username: "root", auth: "password" as const,
      keyPath: null, jumpProfileId: "j1", favorite: true, aiAccess: "read-only" as const, aiNotes: "Docker nginx stack",
      hasSecret: true, hasTotp: true, hasProxySecret: true,
    };
    const { hasSecret: _, hasTotp: __, hasProxySecret: ___, ...rest } = p;
    expect(profileInput(p)).toEqual(rest);
  });
});
