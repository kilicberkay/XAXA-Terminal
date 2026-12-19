# Known Limitations

This list documents real architectural boundaries and platform constraints verified directly in the v0.9.33 source code.

## Protocols & Remote Desktop

- **Windows embedded RDP (`IronRDP` only)**: The runtime `libfreerdp3` C bridge (`rdp_freerdp.rs`) is compiled for Linux and macOS only. On Windows, embedded RDP tabs use pure-Rust `IronRDP`, which does not yet support GPU H.264/AVC444 video, RD Gateway, shared folders, microphone, printer/smartcard redirection, start programs, legacy TLS 1.0/1.1, or Suppress Output PDU for hidden tabs. Use the built-in external FreeRDP 3 launcher when those features are needed on Windows.
- **RDP keyboard layout detection**: RDP scancode layout is inferred from the UI/system locale (`rdpScancodes.ts`) rather than queried directly from the OS keyboard layout API.
- **RDP video recording**: Requires external `ffmpeg` installed on `PATH`.
- **S3 & WebDAV file managers**: Support single-file transfers only (no recursive folder upload/download), no pause/resume, no binary preview (`readBytes`), no remote find/archive/chmod. External-edit save on FTP and S3 is non-atomic (read-then-write), unlike SFTP and WebDAV ETag-guarded saves.
- **SSH agent certificates**: OpenSSH user certificates held inside an `ssh-agent` are currently skipped; file-based user certificates are supported (`ssh.rs`).
- **TOTP parameters**: Built-in TOTP autofill supports standard RFC 6238 `SHA-1` / `6 digits` / `30 s` secrets only (`totp.rs`).
- **Protocols not implemented**: No native Docker/Podman socket client (only read-only `docker ps`/`podman ps` over SSH in Server Stats), no Kubernetes client, no Mosh, no SMB/CIFS, and no database clients.

## Monitoring & Platform Features

- **Remote Server Stats**: Supported for remote **Linux** hosts with readable `/proc` only (`stats.rs`); macOS/BSD/Windows SSH servers report unsupported. BusyBox hosts fall back to `/` disk reporting.
- **Local listening TCP port badges**: Implemented on **Linux only** (`/proc/net/tcp{,6}` in `ports.rs`); not yet available on macOS or Windows.
- **Screenshot protection**: Supported on Windows and macOS (`set_content_protected`); hidden on Linux where Wayland/X11 compositors do not enforce it.
- **RDP keyboard grab**: Implemented on Linux (GTK/GDK) only.
- **macOS Dock → Quit**: `⌘Q` triggers XAXA's quit confirmation (including running-agent protection), whereas macOS Dock → Quit sends `terminate:` directly and bypasses the confirmation prompt (`lib.rs`).

## UI, Editor, Git & Sync Edge Cases

- **WebGL context cap**: Active xterm WebGL contexts are capped at 9 panes (`TerminalPane.svelte`); additional panes render via canvas/DOM automatically.
- **Built-in text editor & diff**: Uses line-based regex syntax highlighting (no multi-line strings/comments/heredocs); line numbers hide when word wrap is enabled; expanded diff regions are not virtualized.
- **Session log timestamps**: Automatic per-line timestamps fix the local UTC offset when the log opens and do not shift mid-session across DST transitions (`session_log.rs`).
- **Git workspaces**: `.gitattributes` `text`/`eol` filters are not evaluated; macOS path normalization assumes case-insensitive APFS (`git.rs`, `projects.svelte.ts`).
- **BYO-Sync `known_hosts`**: If a synced `known_hosts` entry is explicitly refused on one device, that line may be omitted on the next vault write until a device that accepted it re-syncs (`vault/sync.rs`).
- **Importers**: MobaXterm FTP/Telnet import reads host/port/user only (not FTP TLS/passive flags); FileZilla sites protected by FileZilla's master password are flagged as locked and skipped; `~/.ssh/config` resolution is capped at 2,000 host aliases.
- **Code signing**: Windows and macOS releases are not OS code-signed/notarized yet (see [docs/CODE_SIGNING.md](../CODE_SIGNING.md)); SHA-256 checksums, Minisign updater signatures, and GitHub SLSA provenance attestations are provided instead.
