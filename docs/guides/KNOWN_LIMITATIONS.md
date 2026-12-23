# Known Limitations

This list documents real architectural boundaries and platform constraints verified directly in the v0.9.39 source code.

## Protocols & Remote Desktop

- **Embedded RDP (`IronRDP` on Windows and official macOS `.dmg`)**: The runtime `libfreerdp3` C bridge (`rdp_freerdp.rs`) is bundled in the Linux `.deb`, `.rpm`, and Arch packages and can be built from source on Linux/macOS; the official macOS `.dmg` does not package it. On Windows and official macOS builds, embedded RDP tabs use pure-Rust `IronRDP`, which does not yet support GPU H.264/AVC444 video, RD Gateway, shared folders, microphone, printer/smartcard redirection, start programs, or legacy TLS 1.0/1.1. Use the built-in external FreeRDP 3 launcher when those features are needed.
- **RDP keyboard layout detection**: RDP scancode layout is inferred from the UI/system locale (`rdpScancodes.ts`) rather than queried directly from the OS keyboard layout API.
- **RDP and VNC clipboard**: Text only. Images and files copied on this computer are not sent; the first `Ctrl+V` in a session says so.
- **VNC dead keys on macOS**: Composed characters (`´` + `e`) are not sent; use **Type clipboard**. Windows and Linux compose them.
- **RDP video recording**: Requires external `ffmpeg` installed on `PATH`.
- **S3 & WebDAV file managers**: Support single-file transfers only (recursive folder copy is available through mirror preview), no pause/resume (a dropped connection repeats only the part or chunk it hit), no remote find/archive/chmod. External-edit save on S3 is non-atomic (read-then-write); FTP saves are atomic via temp file + rename in the same folder with an in-place fallback, unlike SFTP and WebDAV ETag-guarded saves.
- **Deleting FTP folders**: A folder that holds something is entered only with proof that it is no link. Servers that answer every refusal with the same unknown text (the texts of FileZilla Server and BusyBox `ftpd` are known), or allow neither uploads nor renames, give no such proof, so full folders cannot be deleted there: nothing inside is deleted and the message names the folder. If the connection is lost during the check, the folder itself can be left as `<name>.xaxa-*.tmp` with its contents (the message gives that name; rename it back), or a hidden temporary folder `.<name>.xaxa-*.tmp` can stay beside it.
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
