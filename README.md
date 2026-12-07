<div align="center">
  <picture><source media="(prefers-color-scheme: dark)" srcset="docs/brand/readme-header-dark.svg"><img alt="XAXA — Own the connection." src="docs/brand/readme-header-light.svg"></picture>
  <h1>XAXA Terminal</h1>
  <p>
    <strong>No account. No cloud. No telemetry.</strong><br />
    A local-only SSH, SFTP, and local terminal client.<br />
    A lightweight, open-source, cross-platform alternative to MobaXterm — built with Tauri 2 (Rust) and Svelte 5.
  </p>

  <p>
    <a href="https://github.com/kilicberkay/xaxa-terminal/releases">
      <img src="https://img.shields.io/github/v/release/kilicberkay/xaxa-terminal?style=flat-square&color=C02863" alt="Latest Release" />
    </a>
    <a href="https://github.com/kilicberkay/xaxa-terminal/actions/workflows/ci.yml">
      <img src="https://img.shields.io/github/actions/workflow/status/kilicberkay/xaxa-terminal/ci.yml?style=flat-square&label=CI" alt="CI Status" />
    </a>
    <a href="LICENSE">
      <img src="https://img.shields.io/github/license/kilicberkay/xaxa-terminal?style=flat-square" alt="MIT License" />
    </a>
    <img src="https://img.shields.io/badge/platforms-Windows%20%7C%20Linux%20%7C%20macOS-555?style=flat-square" alt="Platforms" />
  </p>

  <p>
    <a href="#features">Features</a> •
    <a href="#screenshots">Screenshots</a> •
    <a href="#security--privacy">Security</a> •
    <a href="#installation">Installation</a> •
    <a href="#build-from-source">Build from Source</a> •
    <a href="#keyboard-shortcuts">Shortcuts</a>
  </p>
</div>

<p align="center">
  <img src="docs/screenshots/terminal-sftp-dark.png" alt="XAXA Terminal — SSH terminal, SFTP side panel, and live server stats in dark mode" width="100%" />
</p>

---

## Features

### Terminal & Workflow
- **Tabs & Grid Split Panes:** Drag-to-reorder tabs, grid & main+stack split layouts (up to 3×3) with per-pane independent shells or SSH profiles, WebGL-accelerated `xterm.js` rendering, in-terminal search, and session recording (plain text or raw ANSI).
- **Multi-Exec:** Broadcast input simultaneously across multiple selected terminal panes.
- **Local Shells:** Open local `zsh`, `bash`, `fish`, PowerShell 7, WSL distributions, Git Bash, or Command Prompt sessions alongside your SSH tabs, with a configurable default shell.
- **Serial & Telnet Terminals:** Open serial ports (COM / `/dev/tty*`, with data bits, parity, stop bits and flow control) and Telnet sessions as terminal tabs.
- **Command Palette:** `Ctrl+K` / `Ctrl+Shift+P` for quick access to sessions and actions.
- **Snippets:** Save reusable commands in the encrypted vault and execute or paste them with a single click.
- **Themes & Localization:** Adaptive Dark and Light themes, plus 10 built-in languages — English, Turkish, German, French, Spanish, Portuguese (BR), Russian, Indonesian, Simplified Chinese, and Arabic (full RTL).

### SSH & Security
- **Authentication:** Password, private key (with passphrase), OpenSSH user certificates, SSH agent, and 2FA / keyboard-interactive prompts, with optional TOTP code autofill per profile.
- **ProxyJump & Proxies:** Connect through jump/bastion hosts with per-hop authentication and host key verification, or tunnel through HTTP CONNECT and SOCKS5 proxies (with optional username and password).
- **Host Key Verification:** Strict `known_hosts` validation with SHA-256 fingerprints, key-change warnings, `@revoked` enforcement, and a built-in Known Hosts manager.
- **Session Import:** Import existing hosts directly from `~/.ssh/config` (including `Include` directives, port forwards and `ssh -W` ProxyCommand), **FileZilla** (`sitemanager.xml`), **MobaXterm** (`.mxtsessions` / `MobaXterm.ini`), **PuTTY** (`.reg` export), and **WinSCP** (`WinSCP.ini`).
- **SSH Key Generator & `ssh-copy-id`:** Generate Ed25519, RSA or ECDSA keys in the app and install the public key on a server.
- **Per-Profile Options:** Agent forwarding, compression, keep-alive, auto-reconnect, startup commands, auto-start tunnels, color tags, and favorites.
- **Encrypted Master-Password Vault:** Profiles, secrets, known hosts, and snippets are encrypted with **Argon2id + XChaCha20-Poly1305** in a single local file, with configurable auto-lock and password-protected export/import backups. Optional TOTP (RFC 6238) codes can be stored in the vault, and the vault file can live in a folder of your choice (e.g. a synced directory you control).
- **Screenshot Protection:** Hides window contents from screen capture and recording tools on Windows and macOS.

### SFTP, FTP & File Manager
- **Protocols:** SFTP over SSH, plus standalone **FTP / FTPS / FTPES** connections (passive with automatic active fallback, or active mode per profile).
- **Side Panel & Dual-Pane Modes:** Browse remote directories next to your shell or switch to a full Local ↔ Remote dual-pane file manager with folder comparison, synchronized browsing, and bookmarks.
- **Folder Follow (OSC 7):** Automatically syncs the SFTP panel with your terminal's working directory, and lets you `cd` the terminal from the file tree.
- **External Editor Round-Trip:** Open remote files in your local editor; saved changes are detected automatically and uploaded back (with an optional diff review mode).
- **Remote Tools:** Remote find, archive and extract, remote-to-remote copy, a built-in syntax-highlighted text editor, and local file manager operations (create, rename, delete).
- **Transfer Queue:** Resumable uploads/downloads (SFTP and FTP), concurrent transfer limits, bandwidth throttling, and drag-and-drop support.

### Desktop Integration
Autostart at login, start minimized to the tray, close to tray, window-state persistence, native notifications, and optional background update downloads (see **Settings**).

### Networking & Monitoring
- **Port Forwarding:** Create and manage local (`-L`), remote (`-R`), and dynamic SOCKS5 (`-D`) SSH tunnels from a dedicated view.
- **Live Server Stats:** Lightweight status bar showing CPU, memory, network throughput, uptime, active sessions, and disk usage for connected Linux servers.

---

## Screenshots

### Dual-Pane SFTP File Manager
<p align="center">
  <img src="docs/screenshots/file-manager-dark.png" alt="Dual-pane SFTP file manager alongside SSH terminal" width="100%" />
</p>

### Port Forwarding (`-L` Local & `-D` Dynamic SOCKS5)
<p align="center">
  <img src="docs/screenshots/port-forwards-dark.png" alt="Port forwarding tunnel manager" width="100%" />
</p>

### Light Theme
<p align="center">
  <img src="docs/screenshots/terminal-sftp-light.png" alt="XAXA Terminal in light mode" width="100%" />
</p>

---

## Security & Privacy

XAXA Terminal is designed to keep all credentials and infrastructure metadata strictly on your machine.

| Aspect | Implementation |
| --- | --- |
| **Cloud & Accounts** | None — 100% local-only, no accounts, no cloud sync, no backend server. |
| **Telemetry** | None — zero analytics or crash reporting. |
| **Vault Encryption** | Argon2id (`64 MiB`, `t=3`, `p=1`) key derivation + XChaCha20-Poly1305 AEAD with random salt, per-write 24-byte nonce, and header AAD. |
| **Memory Hygiene** | Master password is never written to disk; keys and decrypted vault contents are zeroized and cleared from memory when locked. |
| **Private Keys** | Key files are never copied into the vault; only their file path is stored. |
| **Remember on this device (opt-in)** | Off by default. When enabled, the derived vault key (never the master password) is stored in the OS keychain (macOS Keychain, Windows Credential Manager, Linux Secret Service) so the vault opens without a password at startup. Anyone with access to your signed-in OS account can then open the vault. Changing the password updates the stored key; resetting the vault removes it. |
| **Signed Updates** | Optional update checks (`github.com` / `objects.githubusercontent.com`) are opt-in and can be disabled in **Settings → Updates**. Packages are verified against the embedded minisign public key before installation. |

**Vault file location (`vault.xaxa`):**
- **Linux:** `~/.config/com.xaxa.terminal/`
- **Windows:** `%APPDATA%\com.xaxa.terminal\`
- **macOS:** `~/Library/Application Support/com.xaxa.terminal/`

> **Note:** Non-sensitive UI preferences (theme, font size, language, recent sessions) are stored in webview `localStorage`. A forgotten master password cannot be recovered — use **Settings → Security → Export** to keep encrypted backups. See [SECURITY.md](SECURITY.md) to report security issues.

---

## Installation

Pre-built binaries are available on the [Releases](https://github.com/kilicberkay/xaxa-terminal/releases) page.

> Release packages are not OS code-signed (no Authenticode signing or Apple notarization yet; this needs paid certificates), so your OS may show a first-run warning. In-app updates are independently signed with the project's minisign updater key.

### Windows
Download and run `XAXA.Terminal_<version>_x64-setup.exe` (per-user install, no administrator rights required).  
If SmartScreen displays a warning, click **More info** → **Run anyway**.

### Debian / Ubuntu
```sh
sudo apt install ./XAXA.Terminal_<version>_amd64.deb
```

### Fedora / openSUSE
```sh
sudo dnf install ./XAXA.Terminal-<version>-1.x86_64.rpm      # Fedora
sudo zypper install ./XAXA.Terminal-<version>-1.x86_64.rpm   # openSUSE
```

### Linux AppImage
```sh
chmod +x XAXA.Terminal_<version>_amd64.AppImage
./XAXA.Terminal_<version>_amd64.AppImage
```

### Arch Linux
Each release includes a `PKGBUILD` and `SRCINFO` (the `.SRCINFO` file, uploaded without the leading dot) for `xaxa-terminal-bin`. Pre-releases do not get a `PKGBUILD`. Download `PKGBUILD` into an empty directory and build:
```sh
makepkg -si
```

### macOS
Download `aarch64.dmg` (Apple Silicon) or `x64.dmg` (Intel) and drag **XAXA Terminal** to **Applications**.  
Because the app is not notarized by Apple, clear the quarantine attribute if Gatekeeper blocks it:
```sh
xattr -dr com.apple.quarantine "/Applications/XAXA Terminal.app"
```

---

## Build from Source

**Prerequisites:** [Node.js](https://nodejs.org/) LTS, [Rust](https://rustup.rs/) (stable), and platform-specific Tauri 2 dependencies:

- **Debian / Ubuntu:**
  ```sh
  sudo apt install build-essential pkg-config libwebkit2gtk-4.1-dev libssl-dev libxdo-dev libayatana-appindicator3-dev librsvg2-dev patchelf
  ```
- **Fedora:**
  ```sh
  sudo dnf install webkit2gtk4.1-devel openssl-devel libxdo-devel libappindicator-gtk3-devel librsvg2-devel patchelf
  sudo dnf group install "c-development"
  ```
- **Arch Linux:**
  ```sh
  sudo pacman -S --needed base-devel webkit2gtk-4.1 openssl xdotool libappindicator-gtk3 librsvg patchelf
  ```
- **Windows:** Microsoft C++ Build Tools (*Desktop development with C++*) and WebView2.
- **macOS:** Xcode Command Line Tools (`xcode-select --install`).

**Build & Run:**
```sh
npm ci
npm run tauri dev     # Run in development mode with HMR
npm run tauri build   # Build production bundles in src-tauri/target/release/bundle/
```

**Run Tests & Checks:**
```sh
npm run check         # Svelte & TypeScript diagnostics
npm test              # Frontend unit & component tests (Vitest)
cd src-tauri && cargo clippy --all-targets && cargo test --lib
```

---

## Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `Ctrl+Shift+T` | Open a new local terminal |
| `Ctrl+Shift+W` | Close the focused pane (closes the tab when it is the last pane) |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | Next / previous tab |
| `Ctrl+1` – `Ctrl+9` | Switch to tab 1–9 (outside the terminal) |
| `Ctrl+Alt+1` – `Ctrl+Alt+9` | Switch to tab 1–9 (also inside the terminal) |
| `Ctrl+Shift+D` | Split active terminal pane |
| `Ctrl+Shift+Z` | Zoom / restore the focused pane (in terminal) |
| `Ctrl+Alt+Arrow` | Move focus between split panes |
| `Ctrl+Shift+C` / `Ctrl+Shift+V` | Copy / paste in terminal |
| `Ctrl+B` | Toggle sidebar (outside the terminal) |
| `Ctrl+Shift+B` | Toggle the SFTP side panel on SSH tabs; sidebar on other tabs |
| `Ctrl+K` (outside terminal) / `Ctrl+Shift+P` | Command palette |
| `Ctrl+,` | Open settings |
| `Ctrl+=` / `Ctrl+-` / `Ctrl+0` | Increase / decrease / reset terminal font size |
| `Ctrl+Shift+F` | Search in terminal |
| `Ctrl+Click` | Open link in terminal |
| `Ctrl+S` / `Ctrl+F` | Save / find in built-in file editor |
| `Ctrl+F` or `/` / `F2` / `F5` | Filter / rename / refresh in file manager |
| `Ctrl+Shift+L` | Lock vault immediately |

App shortcuts can be reassigned in Settings → Shortcuts.

On macOS, use `Cmd` instead of `Ctrl` (pane focus and `Ctrl+Alt+1` – `Ctrl+Alt+9` keep `Ctrl+Alt`); `Cmd+B`, `Cmd+K` and `Cmd+1` – `Cmd+9` work inside the terminal too.

---

## License

[MIT](LICENSE) © 2026 Berkay KILIÇ
