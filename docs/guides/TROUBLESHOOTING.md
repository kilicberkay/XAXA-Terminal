# Troubleshooting & FAQ

## Installation & Launch

### Windows SmartScreen warns "Windows protected your PC"
Current releases are not Authenticode-signed yet. Verify the file against `SHA256SUMS.txt` or `gh attestation verify` (see [Installation](INSTALLATION.md#verifying-downloads)), then choose **More info → Run anyway**.

### macOS says the app is damaged or from an unidentified developer
Current macOS builds are not notarized by Apple yet. After verifying the download checksum, remove the quarantine attribute:
```sh
xattr -dr com.apple.quarantine "/Applications/XAXA Terminal.app"
```

### Linux: App won't hide to the system tray
On Linux, XAXA probes D-Bus (`org.kde.StatusNotifierWatcher`) before hiding the window. On desktop environments without a StatusNotifier host (for example, stock GNOME without an AppIndicator extension), XAXA intentionally refuses to hide so the window cannot become unreachable. Install the GNOME *AppIndicator and KStatusNotifierItem Support* extension or disable close-to-tray.

### Windows: Diagnosing a startup crash
During the first 120 seconds of launch on Windows, XAXA writes local startup diagnostics to `%LOCALAPPDATA%\com.xaxa.terminal\logs\startup.log`. This log never leaves your machine. Redact local paths before attaching it to an issue.

### The vault does not open with my master password
After a failed unlock, the unlock screen offers the backup (`vault.xaxa.bak`) with its date. It opens with the password it was made with. The vault file that did not open is kept next to it.

---

## Protocols & Connections

### RDP uses IronRDP instead of FreeRDP 3 on Linux
Open **Session info & stats** inside the RDP toolbar to see the active engine (`FreeRDP 3` vs `IronRDP`). To activate the embedded FreeRDP 3 engine on `.deb`, `.rpm`, or Arch packages, ensure `libfreerdp3` is installed:
- Ubuntu 24.04 / Debian: `sudo apt install libfreerdp3-3 libfreerdp-client3-3 libwinpr3-3`
- Fedora: `sudo dnf install freerdp-libs`
- Arch Linux: `sudo pacman -S freerdp`

On **Windows**, embedded in-tab RDP always uses pure-Rust IronRDP; use the external native FreeRDP launcher button in the RDP profile/toolbar if you need FreeRDP 3 features (RD Gateway, H.264 GFX, shared folders, smartcards).

### SSH says "Host key verification failed" or "Host key changed"
XAXA verifies host keys strictly against both its encrypted vault and `~/.ssh/known_hosts`. If a server was legitimately rebuilt and its key changed, open **Settings → Security & Vault → Known Hosts** (or remove the stale entry from `~/.ssh/known_hosts`), confirm the new SHA-256 fingerprint out of band, and reconnect.

### SFTP fails on OpenWrt, BusyBox, or minimal routers
XAXA automatically falls back to **SCP (`scp -f` / `scp -t`)** when the remote SSH server does not provide an SFTP subsystem. If transfers still fail on very old devices, enable **Compatibility mode** on the profile (smaller packets and single channel).

### X11 forwarding doesn't open GUI windows on Windows
Windows does not include an X server. Install **VcXsrv** or **X410**, confirm the display address in the SSH profile (default `127.0.0.1:0.0`), and keep **Trusted (`-Y`)** enabled unless your X server bundles `xauth`.

### Linux Wayland: Clipboard copy/paste fails inside WebKitGTK
WebKitGTK can restrict Web Clipboard access in some Wayland sessions. XAXA automatically falls back to native clipboard utilities (`wl-copy`/`wl-paste` on Wayland, `xclip`/`xsel` on X11) if they are installed on `PATH`.

---

## Terminal & Performance

### Terminal switches from WebGL to DOM after opening many split panes
By design, XAXA caps active `@xterm/xterm` WebGL contexts at **9** (`TerminalPane.svelte`) using LRU eviction so browser/GPU context limits are not exceeded. Oldest hidden panes drop back to canvas/DOM rendering seamlessly.

### Video recording in RDP/VNC says `ffmpeg` not found
MP4 recording (`rdp_record_start`) pipes frames to an external `ffmpeg` binary on your `PATH`. Install `ffmpeg` via your OS package manager to enable `.mp4` recording.

---

## Frequently Asked Questions

**Does XAXA Terminal have a cloud sync service or user accounts?**
No. There is no account system, backend server, or telemetry. To sync profiles across machines, put `vault.xaxa` in a folder managed by Syncthing, Nextcloud, iCloud Drive, OneDrive, or your own Git repo (**Settings → Security & Vault → Vault location**).

**Can I recover a forgotten master password?**
No. Because encryption uses Argon2id and XChaCha20-Poly1305 locally with no server or escrow, a forgotten master password cannot be recovered. Keep encrypted vault exports in a safe backup location.

**Does XAXA Terminal include a built-in AI model or send my terminal output to an LLM?**
No. The **Agent Cockpit** strictly monitors local CLI coding agents you run yourself (Claude Code, Codex, Antigravity, Gemini CLI, Aider, OpenCode, etc.) via standard terminal escape sequences (OSC 7501 and OSC 133). No terminal output is ever sent to any AI service by XAXA.

**Why isn't XAXA Terminal built on Electron?**
XAXA uses Tauri 2 (a native Rust backend paired with your OS's built-in WebView), producing 7–10 MiB native installers and ~123 ms cold window startup without shipping a bundled Chromium runtime.
