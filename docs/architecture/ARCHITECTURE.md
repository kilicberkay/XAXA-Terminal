# System Architecture

XAXA Terminal is built with **Tauri 2** (Rust Edition 2024 backend + native OS WebView) and **Svelte 5** (runes + TypeScript 6 + Tailwind CSS 4 + Vite 8). Every protocol engine, cryptographic primitive, and OS integration runs natively in Rust; the WebView renders UI chrome, `@xterm/xterm` terminal canvases, and remote desktop frames.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../diagrams/system-architecture-dark.svg">
  <img alt="XAXA Terminal system architecture: Svelte 5 WebView, Tauri 2 IPC boundary, Rust Tokio async protocol engines, and local encrypted storage" src="../diagrams/system-architecture-light.svg" width="100%">
</picture>

## High-Level Layers

### 1. Presentation Layer (`src/`)

- **Framework**: Svelte 5 (`^5.61.0`), TypeScript (`~6.0.3`), Tailwind CSS 4 (`^4.3.5`), Vite 8 (`^8.4.3`).
- **Footprint**: 67 Svelte components, 45 `src/lib/*.ts` modules, 10 locales (with full RTL layout for Arabic), bundled Geist & Geist Mono variable fonts (`@fontsource-variable/*`, zero CDN requests).
- **Terminal Rendering**: `@xterm/xterm 6.0` with 7 addons (`fit`, `webgl`, `search`, `web-links`, `unicode11`, `unicode-graphemes`, `image`). Active WebGL contexts are capped at 9 via LRU eviction to prevent GPU context exhaustion in large multi-pane workspaces; hidden panes gracefully drop back to DOM/canvas. Keyword highlighting runs in a dedicated Web Worker (`regexWorker.ts`) for ReDoS safety.
- **Lazy Code Splitting (`vite.config.ts`)**: Heavy views (`FileManager`, `DesktopTab`, `ProfileDialog`, `SettingsDialog`, `terminal-webgl`, `terminal-images`, `terminal-graphemes`, locales) are split into lazy chunks; CI enforces a strict `<= 650 KiB` entry bundle budget (`bundlePerfGate.test.ts`).

### 2. Window Roles & Multi-Window Architecture

XAXA Terminal coordinates three window roles with minimal per-window Tauri capabilities (`src-tauri/capabilities/`):

1. **`main` (`default.json`)**: Primary shell — Sidebar (`Connections` / `Projects`), `TabBar`, Home or active tab content, right `Drawer` (Snippets, History, Clipboard, Transfers, Live Connections), `StatusBar`, modals, and `LockScreen`.
2. **`tab-<N>` (`tab-window.json`)**: Detached live terminal, VNC, or RDP tabs dragged out into independent OS windows; running backend streams re-attach seamlessly via `term_attach`, `vnc_attach`, or `rdp_attach`.
3. **`rdp-mon-*` (`rdp-monitor.json`)**: Companion windows for multi-monitor RDP sessions (`DesktopMonitorWindow.svelte`).

### 3. IPC & Frame Transport Boundary

- **Tauri 2 IPC**: **308 `#[tauri::command]` handlers** registered in `src-tauri/src/lib.rs`, uniformly wrapped in `guard_locked` (rejecting all commands outside the 49-command safe allowlist while the vault is locked).
- **Terminal Data Flow**: Backend PTY/SSH/Telnet/Serial readers push chunks over Tauri channels with frontend backpressure (`term_ack`) so large terminal floods do not exhaust WebView memory.
- **Remote Desktop Streaming (`desktop_ws.rs`)**: RDP video frames (raw RGBA or FreeRDP 3 YUV420P/YUV444P planes) and PCM audio stream over an ephemeral loopback WebSocket (`ws://127.0.0.1:<port>/?token=<uuid>`) rendered directly onto a WebGL/2D `DesktopCanvasRenderer` and Web Audio `DesktopAudioPlayer`. VNC frames use the Tauri channel: frames that follow each other closely share one message, and the window acknowledges what it has drawn, which holds the server back.

### 4. Rust Async Core (`src-tauri/src/`, 49 production modules)

Powered by `tokio 1.54`, organized by responsibility:

| Subsystem | Modules | Core Crates | Commands |
| --- | --- | --- | ---: |
| **Remote Desktop (RDP & VNC)** | `rdp.rs`, `rdp_audio.rs`, `rdp_guard.rs`, `rdp_freerdp.rs`, `rdp_native.rs`, `vnc.rs`, `vnc_codec.rs`, `desktop_ws.rs`, `c/freerdp_bridge.c` | `ironrdp 0.19`, `libloading 0.9` (`libfreerdp3`), pure-Rust RFB 3.8, `des`, `flate2` | 64 |
| **SFTP, SCP & Local Files** | `sftp.rs`, `scp.rs`, `fs_local.rs`, `external_edit.rs`, `drag_out.rs`, `ops.rs` | `russh-sftp 4.0`, `gtk`/`gdk` (Linux), `windows` COM virtual stream (Win), `drag` (macOS) | 57 |
| **Vault, Profiles & Secrets** | `vault.rs`, `vault/sync.rs`, `vault/versions.rs`, `profiles.rs`, `secrets.rs`, `importers.rs`, `sshconfig.rs` | `argon2 0.6`, `chacha20poly1305 0.11`, `zeroize 1.9`, `keyring 3.6` | 56 |
| **FTP, S3 & WebDAV** | `ftp.rs`, `s3.rs`, `webdav.rs`, `tls.rs` | `suppaftp 13.1`, `reqwest 0.13`, `rustls 0.23`, `quick-xml 0.42`, `hmac`/`sha2` | 44 |
| **Git & Projects** | `git.rs`, `ports.rs`, `stats.rs` | Hardened `git` subprocesses, Linux `/proc` & OS process APIs | 24 |
| **SSH, Tunnels, X11 & Keys** | `ssh.rs`, `forward.rs`, `x11.rs`, `keygen.rs`, `known_hosts.rs`, `net.rs` | `russh 0.66.1` (`ring`, `kex-mlkem`), `socket2` | 17 |
| **Terminal, Local PTY, Serial & Telnet** | `local.rs`, `term.rs`, `term/zmodem.rs`, `serial.rs`, `telnet.rs`, `session_log.rs` | `portable-pty 0.9`, `serial2 0.2`, pure-Rust RFC 854 & ZMODEM | 21 |
| **App Lifecycle & Launch** | `lib.rs`, `launch.rs`, `show.rs` | `tauri 2` + 7 desktop plugins (`single-instance`, `autostart`, `window-state`, `dialog`, `updater`, `process`, `notification`) | 14 |

### 5. Mermaid Component Overview

```mermaid
flowchart TB
  subgraph UI["System WebView (Svelte 5 + TypeScript)"]
    Main["Main Window<br/>Sidebar · Projects · Tabs · 3x3 Split"]
    Term["xterm.js 6<br/>WebGL / DOM · OSC 7/52/133/7501"]
    FM["File Manager & Git UI<br/>Dual-Pane · Editor · Diff · Transfers"]
    Desk["DesktopTab & rdp-mon-*<br/>WebGL YUV Canvas · Web Audio"]
  end

  IPC["Tauri 2 IPC (308 cmds · guard_locked)<br/>+ Loopback WS (127.0.0.1 token)"]

  subgraph Core["Rust Tokio Core (49 modules)"]
    SSH["SSH / Tunnels / X11<br/>russh 0.66 + ring"]
    Files["SFTP / SCP / FTP / S3 / WebDAV<br/>russh-sftp · suppaftp · reqwest"]
    RDP["VNC (RFB 3.8) & RDP<br/>ironrdp 0.19 + libfreerdp3 bridge"]
    Local["Local PTY · Serial · Telnet · Git<br/>portable-pty · serial2"]
  end

  subgraph Store["Local Storage & OS"]
    Vault["vault.xaxa<br/>Argon2id + XChaCha20-Poly1305"]
    LocalDB["Device-Local Encrypted<br/>history · clipboard · scrollback · versions"]
    OS["OS Keyring · ssh-agent · Tray · Minisign Updater"]
  end

  Main <--> IPC
  Term <--> IPC
  FM <--> IPC
  Desk <--> IPC
  IPC <--> SSH
  IPC <--> Files
  IPC <--> RDP
  IPC <--> Local
  SSH --> Vault
  Files --> Vault
  RDP --> Vault
  Local --> LocalDB
  Core --> OS
```
