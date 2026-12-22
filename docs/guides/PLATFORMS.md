# Supported Platforms

XAXA Terminal builds and ships native packages for **Linux**, **macOS**, and **Windows** using Tauri 2 (Rust backend + OS-native WebView).

## Verification & testing scope

To stay transparent about what is verified where:

| Platform | Automated CI Build & Unit Tests | Automated UI E2E | Release Smoke Test | Benchmarks in This Repo |
| --- | :---: | :---: | :---: | :---: |
| **Linux (x86_64)** | Ubuntu 22.04 & 24.04 (`ci.yml`) + Docker protocol lab | Ubuntu 24.04 (`ui-e2e.yml`) + nightly memory soak (`nightly.yml`) | `.deb` & AppImage smoke (`release.yml`) | **Yes** (v0.9.34) — CachyOS x86_64 (Kernel 7.3.9) |
| **Windows (x64)** | `windows-latest` (`ci.yml`) + in-process Rust E2E | Hosted Windows Server 2022 (`windows-e2e.yml`, nightly) | Silent NSIS install + portable zip (`release.yml`) | Not measured |
| **macOS (Apple Silicon & Intel)** | `macos-latest` (`ci.yml`) | Manual / CI build only | `.app` startup/SIGTERM smoke (incl. Rosetta x64) | Not measured |

The performance benchmarks published in this repository were measured natively on **Linux x86_64** with the v0.9.34 release build. The screenshots and animated demos show the real v0.9.36 interface in a browser with a simulated backend and sample data; they are not evidence that a protocol or platform was tested.

## Platform-specific behavior matrix

All differences below are verified directly in `src-tauri/src/` and `src/`:

| Capability | Linux | macOS (10.15+) | Windows (x64) |
| --- | --- | --- | --- |
| **WebView runtime** | WebKitGTK 4.1 | WKWebView | Edge WebView2 |
| **Local shells** | `$SHELL` + `/etc/shells` | `$SHELL` + `/etc/shells` (adds Homebrew to `PATH`) | Bundled ConPTY + `OpenConsole.exe`; detects PowerShell 7, Windows PowerShell, `cmd.exe`, Git Bash, and WSL distros |
| **Embedded RDP engine** | Runtime `libfreerdp3` C bridge (`.deb`/`.rpm`/Arch) with automatic fallback to pure-Rust **IronRDP** | **IronRDP only** in the official `.dmg` (no bundled FreeRDP 3 bridge; a source build with the bridge can load `libfreerdp3`); FreeRDP 3-only features require external FreeRDP 3 launcher | **IronRDP only** (pure Rust); FreeRDP 3-only features (GPU H.264, RD Gateway, shared folders, mic, printers, smartcards, start program) require external FreeRDP 3 launcher |
| **External native FreeRDP launcher** | `sdl-freerdp3`, `wlfreerdp3`, `xfreerdp3`, `sdl-freerdp`, `xfreerdp` | `sdl-freerdp3`, `sdl-freerdp` (incl. Homebrew) | `sdl-freerdp3.exe`, `wfreerdp3.exe`, `wfreerdp.exe` |
| **Remote file drag-out to OS** | **KDE**: downloads straight into the drop folder (Dolphin, desktop); other desktops: download-first via GTK (`drag_data_get`) | Download-first via `drag` crate | **Desktop or open Explorer folder**: downloads straight into it; other targets: virtual file streaming (`IDataObject`/`FILEDESCRIPTORW`), which streams bytes on drop. The drag starts immediately |
| **Local terminal resource stats** | Supported (`/proc`) | Supported (macOS APIs) | Supported (Win32 ToolHelp/ProcessStatus + WSL) |
| **Local listening TCP port badges** | Supported (`/proc/net/tcp{,6}`) | Not implemented | Not implemented |
| **Screenshot / capture protection** | Hidden in UI (not enforced by Linux compositors) | Supported (`set_content_protected`) | Supported (`set_content_protected`) |
| **RDP keyboard grab** | Supported (GTK/GDK `seat.grab`) | Not implemented | Not implemented |
| **System tray** | Probed dynamically via D-Bus (`StatusNotifierWatcher`); refuses to hide if no tray host exists | Always available (`Cmd+Q` intercepted for confirmation; Dock → Quit bypasses) | Always available; delayed first show until page load + visibility resync |
| **X11 forwarding** | `xauth` on `PATH`; Unix socket (incl. abstract WSLg) or TCP | `/opt/X11/bin/xauth` (XQuartz) | TCP only (e.g. VcXsrv / X410, default `127.0.0.1:0.0`); Trusted (`-Y`) preselected |
| **Serial port extras** | Adds `/dev/serial/by-id` symlinks; supports Mark/Space parity | Filters out Mark/Space parity in UI | Standard `COM` ports; supports Mark/Space parity |
| **Clipboard defaults & fallbacks** | `Ctrl+Shift+C/V` default; falls back to `wl-copy`/`wl-paste`/`xclip`/`xsel` if WebKitGTK blocks clipboard API | `⌘C`/`⌘V`; configurable left/right Option-as-Meta | `Ctrl+C`/`Ctrl+V` toggle enabled by default |
| **Memory trimming** | `libc::malloc_trim(0)` on session close (returns freed glibc pages from FreeRDP/FFmpeg) | System allocator | System allocator |
| **UNC / network paths (`\\host\share`, host-bearing `file://` git remotes)** | Blocked in vault, secrets and git remote paths | Blocked in vault, secrets and git remote paths | Blocked in vault, secrets, git and RDP paths to prevent NTLM credential leaks |
| **Local startup diagnostics** | Standard stderr | Standard stderr | First 120 s logged locally to `%LOCALAPPDATA%\com.xaxa.terminal\logs\startup.log` |
