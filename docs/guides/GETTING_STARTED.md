# Getting Started

This guide walks through your first five minutes with **XAXA Terminal**: initializing the local encrypted vault, opening a local shell or remote session, and importing existing connections.

## 1. Create your local vault

On first launch, XAXA Terminal asks you to create a **master password** (minimum 10 characters). This password derives a 32-byte key via **Argon2id** (`64 MiB`, `t=3`, `p=1`) to encrypt `vault.xaxa` with **XChaCha20-Poly1305**.

- **No account or cloud registration** is requested or created.
- Your master password is **never written to disk** and cannot be recovered if lost. Back up your encrypted vault via **Settings → Security & Vault → Encrypted export**.
- Optional **Remember on this device** (off by default) stores the derived 32-byte key in your OS keyring (macOS Keychain, Windows Credential Manager, or Linux Secret Service) so the vault unlocks automatically on launch.

## 2. Quick connect in seconds

Use the quick-connect bar at the top of the sidebar — or open the Command Palette (`Ctrl+K` / `⌘K` outside the terminal, or `Ctrl+Shift+P` anywhere) — to connect without creating a profile first:

```text
deploy@192.0.2.11:22
ssh -p 2222 -i ~/.ssh/id_ed25519 deploy@192.0.2.11
sftp://deploy@192.0.2.11/srv/app
ftpes://cdn-deploy@203.0.113.40:21
s3://my-bucket
webdavs://files.example.com/dav
vnc://192.0.2.30:5900
rdp://admin@192.0.2.31:3389
telnet://192.0.2.40:23
```

You can also launch sessions directly from your system shell via CLI arguments (`--profile`, `--sftp`, `--local`, `ssh user@host`) or OS protocol links (`ssh://`, `sftp://`, `telnet://`).

## 3. Open a local terminal or project workspace

- Click **Local Terminal** (or press `Ctrl+Shift+T`) to open a native shell (`/etc/shells` on Linux/macOS; PowerShell 7, Windows PowerShell, `cmd.exe`, Git Bash, and WSL distros on Windows).
- Switch the sidebar toggle from **Connections** to **Projects** and click **Open folder…** (or drag a folder into the window) to work with inline git status, linked worktrees, diff review, and live CLI coding agent tracking (Claude Code, Codex, Antigravity, Gemini CLI, Aider, OpenCode, and other OSC 7501 agents).

## 4. Import existing connections

Bring your existing server inventory without re-typing hosts:

Open **Sidebar → Import** (or **Settings → Backup & Import**) to import from:

- **`~/.ssh/config`** (supports `Include` up to depth 5, `ProxyJump`, `ProxyCommand`, `LocalForward` / `RemoteForward` / `DynamicForward`, and `ForwardX11`)
- **MobaXterm** (`.mxtsessions` / `MobaXterm.ini`, including master-password decryption; SSH, FTP, and Telnet sessions)
- **PuTTY / KiTTY** (`.reg` export)
- **WinSCP** (`WinSCP.ini`)
- **FileZilla** (`sitemanager.xml` / `recentservers.xml`)

> [!NOTE]
> Imported profiles never inherit local group credentials or jump hosts. See [Security Model](SECURITY_MODEL.md) for untrusted import guardrails.

## 5. Next steps

- [Supported Protocols](PROTOCOLS.md) — Configure ProxyJump, SFTP/SCP, FTP/FTPS, S3, WebDAV, VNC, RDP, Serial, or Telnet.
- [Session & Workspace Management](SESSION_MANAGEMENT.md) — Organize folders, group defaults, identities, split layouts, multi-exec, and port forwarding.
- [Keyboard Shortcuts](KEYBOARD_SHORTCUTS.md) — Learn or customize all 29 rebindable shortcuts.
