# Supported Protocols

Every protocol below is implemented in the Rust backend (`src-tauri/src/`) with zero external cloud relays.

## Protocol overview

| Protocol | Rust Module(s) | Engine / Crate | Transport & Security |
| --- | --- | --- | --- |
| **Local PTY** | `local.rs`, `term.rs` | `portable-pty 0.9` (+ bundled ConPTY on Windows) | Local OS pseudo-terminal (incl. WSL distros) |
| **SSH** | `ssh.rs`, `forward.rs`, `x11.rs`, `known_hosts.rs` | `russh 0.66.1` (`ring`) | AES-GCM/CTR, ChaCha20, ML-KEM768+X25519 PQ KEX, strict `known_hosts` |
| **SFTP + SCP fallback** | `sftp.rs`, `scp.rs` | `russh-sftp 4.0` + `scp -f`/`-t` over SSH exec | SSH channel; automatic SCP fallback for SFTP-less devices (OpenWrt/Dropbear) |
| **FTP / FTPS / FTPES** | `ftp.rs`, `tls.rs` | `suppaftp 13.1` + `rustls 0.23` | Plain FTP (21), Implicit FTPS (990), Explicit FTPES (`AUTH TLS`), cert pinning; atomic temp+rename saves (in-place fallback) |
| **S3 (compatible)** | `s3.rs` | `reqwest 0.13` + `rustls` + AWS SigV4 (`hmac`/`sha2`) | HTTPS / custom endpoints (AWS S3, Cloudflare R2, MinIO, B2, Spaces, Hetzner); redirects disabled, `.`/`..` key segments rejected |
| **WebDAV / WebDAVS** | `webdav.rs` | `reqwest 0.13` + `rustls` + `quick-xml` | HTTPS/HTTP Basic Auth, ETag conflict checks (`If-Match`), quota reporting; write redirects refused, same-origin safe GET/HEAD/PROPFIND redirects only |
| **VNC** | `vnc.rs`, `vnc_codec.rs` | Pure-Rust RFB 3.8 (RFC 6143) | None / VNC Auth / VeNCrypt X509 TLS (pinned certs) / SSH Jump tunnel |
| **RDP** | `rdp.rs`, `rdp_freerdp.rs`, `rdp_native.rs` | `ironrdp 0.19` (all OS) + runtime `libfreerdp3` (Linux packages; optional macOS source builds) | NLA/TLS only (plain RDP disabled), cert pinning, SSH Jump tunnel |
| **Telnet** | `telnet.rs` | Pure-Rust async RFC 854 | TCP (ECHO, SGA, BINARY, NAWS, TTYPE, NEW-ENVIRON, RFC 2217) |
| **Serial** | `serial.rs` | `serial2 0.2` | Local UART / `COM` / `/dev/ttyUSB*` / `/dev/serial/by-id/*`; a port opens in one tab only; line end, hex view, local echo and reopening are kept in the session |
| **ZMODEM** | `term/zmodem.rs` | Pure-Rust CRC-16 | In-band transfer of one file (up to 4 GiB) over local, SSH, or serial terminal; streams with a 1 MiB window and repeats damaged data |
| **Wake-on-LAN** | `rdp.rs` (`wol_wake`) | `std::net::UdpSocket` | Broadcast UDP magic packet (default port 9) |

> [!NOTE]
> XAXA Terminal does **not** implement native Docker/Podman socket clients (only read-only `docker ps -a` / `podman ps -a` via SSH in Server Stats), Kubernetes, Mosh, SMB/CIFS, or database protocols.

---

## SSH

- **Authentication**: Password, OpenSSH/PEM/PuTTY PPK private keys (file path or vault-embedded up to 64 KiB, with passphrase), OpenSSH user certificates (file-based or held in `ssh-agent`), `ssh-agent` (including FIDO2 / YubiKey hardware keys; without a usable agent key the unencrypted `~/.ssh/id_ed25519`, `id_ecdsa` and `id_rsa` files are tried), `AuthenticationMethods publickey,password`, keyboard-interactive / 2FA, and built-in RFC 6238 TOTP autofill (SHA-1, 6 digits, 30 s).
- **Cryptography**: `russh 0.66.1` with `ring`; supports post-quantum `mlkem768x25519-sha256` key exchange (displayed in the toolbar), Ed25519, ECDSA, and RSA keys. Legacy CBC, 3DES, and DSA are intentionally omitted.
- **Routing & Proxies**: Multi-hop `ProxyJump` chains (per-hop auth & host-key check), custom `ProxyCommand` (`%h`, `%p`, `%r` — works with `cloudflared`, AWS SSM, `nc`), HTTP CONNECT and SOCKS5 proxies, Happy Eyeballs (RFC 8305) dual-stack fallback.
- **Tunnels & X11**: Local (`-L`), Remote (`-R`), and Dynamic (`-D`, SOCKS5 & HTTP CONNECT) port forwarding with live RX/TX counters, the last connection error and auto-start per profile; tunnels come back after a reconnect. Untrusted (`-X`) and trusted (`-Y`) X11 forwarding with randomized cookies.
- **Key Generation**: Built-in Ed25519, RSA-3072/4096, ECDSA-P256/384/521, and FIDO2 (`ed25519-sk`/`ecdsa-sk` via `ssh-keygen`) keypair generator with `ssh-copy-id` deployment; failed generation removes partial/private files.
- **Server Telemetry (Linux remote hosts)**: Live CPU %, load average, memory, disk mounts, network RX/TX rates, uptime, logged-in users, listening TCP ports (with one-click `-L` forward), read-only Docker/Podman containers, and read-only `systemd` services.

## File Manager Protocol Capabilities

Verified against `src/components/fm/capabilities.ts`:

| Capability | SFTP (incl. SCP fallback) | FTP / FTPS / FTPES | S3 (compatible) | WebDAV / WebDAVS |
| --- | :---: | :---: | :---: | :---: |
| Browse, mkdir, rename, delete | Yes | Yes | Yes | Yes |
| Single-file upload & download | Yes | Yes | Yes | Yes |
| Recursive folder transfers | Yes (12-worker small-file pool) | Yes (pooled connections, also for scans and deletes) | No (single files only) | No (single files only) |
| Multi-channel large transfers | Yes (1, 2, or 4 channels ≥ 64 MiB) | Yes (up to 10 parallel) | Multipart upload/copy; downloads ≥ 16 MiB over up to 8 connections | Nextcloud chunked upload (4 at once); downloads ≥ 16 MiB over up to 8 connections |
| Pause & resume transfers | Yes (`sftp-parts.json`) | Yes (`REST`/`APPE`; with a saved session also after a restart) | No | No |
| Speed limits & retry queue | Yes | Yes | Yes | Yes |
| Files of 1 MB or less at once | Up to 8 | As set in "Simultaneous transfers" | Up to 8 | Up to 8 |
| SHA-256 integrity verification | Yes (via remote `sha256sum`/`shasum`) | Yes (if server supports `HASH`) | No | No |
| Built-in text editor & diff | Yes (+ Save with sudo) | Yes | Yes | Yes (ETag `If-Match`) |
| External editor round-trip | Yes (text & binary ≤ 100 MiB) | Yes (UTF-8 ≤ 5 MiB) | Yes (UTF-8 ≤ 5 MiB) | Yes (UTF-8 ≤ 5 MiB + ETag) |
| Remote file version history | Yes | Yes | Yes | Yes |
| Binary / image preview | Yes | Yes | Yes | Yes |
| Remote find & archive/extract | Yes | No | No | No |
| `chmod` / `chown` / symlinks | Yes (`chmod`, `chown`, symlinks) | `chmod` only | No | No |
| Server-side copy | Yes | No | No | No |
| Free space / quota display | Yes | No | No | Yes |

**Transfers after a restart**: transfers of a saved session can be restored on the next start. FTP continues downloads when the server gives file times, and uploads that replace a file through a temp file; uploads of new files and in-place writes start over. Declining the restore deletes the partial files, those on a server at the next connection to that profile.

**Files that already exist**: every conflicting file gets its own question (skip, rename, resume, overwrite, or overwrite only if newer or of another size). One checkbox applies the answer to the rest of the transfer; closing the question skips the rest. Files left out are reported with their number.

**Save & redirect behavior**:

- **FTP / FTPS / FTPES**: Saves upload to a temp file in the same folder and renames it over the target, so an interrupted transfer never truncates the target. When the server refuses rename/mode preservation, the target is overwritten in place as a fallback (symlinks are always written in place so the link itself is kept). A refused data connection or a full server during the upload to the temp file never leads to that fallback: the original stays as it is. Deleting a folder never deletes what a link in it points to: a folder is entered only with proof that it is one (see [Known Limitations](KNOWN_LIMITATIONS.md)). Servers that refuse a data connection because they want the TLS session resumed get a new login with TLS 1.2.
- **S3**: HTTP redirects are disabled (any 3xx response fails); object keys/paths containing `.` or `..` segments are rejected so URL normalization cannot diverge from the signed key. Replacing or copying an object keeps its storage class and tags.
- **WebDAV / WebDAVS**: Write methods (`PUT`, `MOVE`, `DELETE`, `MKCOL`) never follow redirects; only same-origin redirects on safe `GET`/`HEAD`/`PROPFIND` requests are followed. The file on the server is compared again right before every write, also on servers that ignore `If-Match`. Where the server would write straight into the old file, an upload gets a name of its own and is moved into place once it is complete.

## Remote Desktop (VNC & RDP)

### VNC (RFB 3.8)
- **Encodings**: Raw, CopyRect, Zlib, ZRLE, Tight + JPEG (lossless refresh once motion settles), Continuous Updates with Fence, Extended Desktop Size, Rich Cursor, Extended UTF-8 Clipboard.
- **Security**: Supports VeNCrypt 0.2 (`X509Vnc` / `X509None`) with explicit SHA-256 certificate pinning and never downgrades to plaintext once TLS is required or pinned. Can also tunnel transparently through any saved SSH jump host in memory; the jump host's own questions (host key, password, 2FA) are asked first.
- **Screen size**: up to 64 megapixels (for example 3×4K or 8K).
- **Clipboard**: text in both directions, up to 2 MiB; larger text is skipped with a notice.
- **Paused picture**: the server is asked to stop sending while the tab is hidden, the window is minimized or the vault is locked.

### RDP (IronRDP & FreeRDP 3)
- **Dual Engine**: Pure-Rust `ironrdp 0.19` works on every platform out of the box (NLA/TLS, CLIPRDR clipboard, DisplayControl dynamic resize & multi-monitor, RDPSND audio). On Linux packages (`.deb`, `.rpm`, Arch), when `libfreerdp3` is present, XAXA loads the runtime C bridge (`libxaxa_freerdp`) to unlock **GFX H.264/AVC444**, **RD Gateway**, **shared folder / printer / smartcard / microphone redirection**, **legacy TLS**, and **start program**. The official macOS `.dmg` does not bundle the bridge and uses IronRDP; a macOS source build can include it.
- **Clipboard**: text in both directions, up to 8 MiB. Images and files are not transferred.
- **Paused picture**: the server is asked to stop sending while the tab is hidden, the window is minimized or the vault is locked. A recording ends when the vault locks.
- **Session end**: a sign-out, an administrator, a time limit or another connection taking over ends the session without an automatic reconnect.
- **Controls**: Fit / Stretch / 1:1 / Zoom scaling, DPI (100–200%), view-only mode (enforced in backend), special keys (`Ctrl+Alt+Del`, `Win+L/D/R`, `Alt+Tab`, `Alt+F4`, `Ctrl+Shift+Esc`), stored-secret typing, lock-and-disconnect, Desktop Wall multi-session preview grid, screenshot annotator with solid-box Redact tool, `.mp4` recording (via external `ffmpeg`), `.rdp` import/export, and external native FreeRDP 3 launch.

## Serial & Telnet

- **Serial**: Custom baud rates, data bits, parity (`none`/`odd`/`even`; `mark`/`space` on Linux & Windows), stop bits, hardware/software flow control, Linux `/dev/serial/by-id` paths, hex view, local echo, configurable line endings, DTR/RTS/Break line controls, Expect auto-reply rules, and automatic session logging. Ports open with DTR and RTS on, on every platform; boards such as the Arduino Uno restart when that happens.
- **Telnet**: Async RFC 854 with ECHO, SGA, BINARY, NAWS window resize, TTYPE, NEW-ENVIRON, RFC 2217 COM-PORT, and AYT/IP/BRK menu controls. Local echo pauses while the server announces that it echoes.
