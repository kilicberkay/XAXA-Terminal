<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/readme-header-dark.svg">
  <img alt="XAXA Terminal — Your server. Direct." src="docs/brand/readme-header-light.svg" width="100%">
</picture>

### Local-only SSH, SFTP, FTP/FTPS, S3, WebDAV, VNC, RDP, Telnet, serial and local terminal client for Windows, Linux and macOS.

No account. No cloud. No telemetry. A lightweight, open-source alternative to MobaXterm,<br>
built with Tauri 2 (Rust) and Svelte 5.

[![Latest release](https://img.shields.io/github/v/release/kilicberkay/XAXA-Terminal?style=flat-square&color=C02863&label=release)](https://github.com/kilicberkay/XAXA-Terminal/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/kilicberkay/XAXA-Terminal/total?style=flat-square&color=4A4A52)](https://github.com/kilicberkay/XAXA-Terminal/releases)
[![CI](https://img.shields.io/github/actions/workflow/status/kilicberkay/XAXA-Terminal/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/kilicberkay/XAXA-Terminal/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/kilicberkay/XAXA-Terminal?style=flat-square&color=4A4A52)](LICENSE)
![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20Linux%20%7C%20macOS-4A4A52?style=flat-square)

**[Download the latest release](https://github.com/kilicberkay/XAXA-Terminal/releases/latest)** &nbsp;·&nbsp;
[Install](#install) &nbsp;·&nbsp;
[Features](#features) &nbsp;·&nbsp;
[Security](#security-model) &nbsp;·&nbsp;
[Shortcuts](#keyboard-shortcuts) &nbsp;·&nbsp;
[Build](#build-from-source)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/terminal-sftp-dark.png">
  <img alt="XAXA Terminal: an SSH session to web-01 (Alpine Linux) at /srv/app/config with the SFTP side panel open on the config folder, grouped saved sessions in Favorites, Desktops, Infrastructure, Production and Staging, and live server stats (CPU, RAM, SSH response time, network throughput, uptime and disk usage) in the status bar" src="docs/screenshots/terminal-sftp-light.png" width="100%">
</picture>

## Why XAXA

- **Your infrastructure stays on your machine.** No account, no cloud sync, no backend, no analytics. Profiles, secrets, known hosts and snippets live in one local vault file encrypted with Argon2id and XChaCha20-Poly1305.
- **Every protocol in one window.** SSH, SFTP, FTP/FTPS/FTPES, S3, WebDAV, VNC, RDP, Telnet, serial ports and local shells, with a terminal, a dual-pane file manager, remote desktop tabs and a tunnel manager side by side.
- **Small and native.** A Rust backend on the system WebView instead of a bundled browser.
- **Bring your sessions with you.** Import hosts from `~/.ssh/config`, MobaXterm, PuTTY / KiTTY, WinSCP and FileZilla.

## Tour

<table>
  <tr>
    <td colspan="2" valign="top">
      <a href="docs/screenshots/projects-agents-dark.png"><img alt="Projects view in v0.9.33: the single Projects tab with a count of 4 and a waiting-agent dot, showing api-gateway's Claude Code pane (waiting for approval to run npm test) and Codex pane (working) side by side with a Show only this button; the sidebar shows active status filter pills (Waiting 1, Working 2, Done 1), a waiting-for-you queue (Ctrl+Shift+A), api-gateway pinned at Alt+1 with inline main ↑2 ↓1 branch, 3 changed files (+13 −1), a 2× concurrent-agent badge, Claude Code and Codex rows, a nested auth-fix worktree on fix/auth with 3 files (+7 −1) and a finished Codex agent, and web-app on feature/login with 3 files (+18 −3) and a working Codex agent" src="docs/screenshots/projects-agents-dark.png"></a>
      <p align="center"><b>Projects as workspaces</b>: one Projects tab, inline git headers, worktrees and agent status</p>
    </td>
  </tr>
  <tr>
    <td colspan="2" valign="top">
      <a href="docs/screenshots/git-changes-dark.png"><img alt="Interactive Git Changes dialog for api-gateway with branch selector, Fetch/Pull/Push, a filter and a filename-first list of 10 files mixing staged, modified, deleted, added and untracked entries, the src/server.ts header with an always-visible Discard changes button, and its diff in the default Unified view with Wrap on, Split / Unified / Wrap toggles and a Commit (2 staged) button" src="docs/screenshots/git-changes-dark.png"></a>
      <p align="center"><b>Interactive Git changes & diff review</b> with Unified / Split diff (Unified + Wrap by default), staging, discard and quick commit</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/screenshots/file-manager-dark.png"><img alt="Dual-pane SFTP file manager for web-01 with local /home/dev/projects and remote /srv/app, size, modified, permission and owner columns, a symlink with its target and free space on the server, and an expanded transfer queue with a completed download, a running download, a paused download and a running upload with progress bars, speeds and ETA" src="docs/screenshots/file-manager-dark.png"></a>
      <p align="center"><b>Dual-pane file manager</b> with a resumable transfer queue</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/screenshots/multi-exec-dark.png"><img alt="Four SSH sessions to staging-api, staging-db, staging-web and staging-worker tiled in one tab with multi-exec on: hostname, nginx -v, ls and uptime are typed once and run on all four; the four staging profiles are selected in the sidebar and the status bar shows Multi-exec on: 4 terminals in 1 tab" src="docs/screenshots/multi-exec-dark.png"></a>
      <p align="center"><b>Multi-exec</b>: one command, four servers</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/screenshots/port-forwards-dark.png"><img alt="Port forwarding view with the New tunnel form filled for staging-api and three active tunnels (local, dynamic SOCKS5 and remote) with their live traffic counters" src="docs/screenshots/port-forwards-dark.png"></a>
      <p align="center"><b>Port forwarding</b>: <code>-L</code>, <code>-R</code> and SOCKS5 <code>-D</code></p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/screenshots/command-palette-dark.png"><img alt="Command palette searching for api-gateway over the Projects view: the open project tab followed by its workspace actions New worktree, View git changes, Start Codex, Show project with the Alt+1 shortcut, New terminal and Start Claude Code" src="docs/screenshots/command-palette-dark.png"></a>
      <p align="center"><b>Command palette</b> for projects, sessions, tabs and snippets</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/screenshots/file-history-dark.png"><img alt="History drawer listing connections to web-01 and staging-api and File edited entries for nginx.conf, deploy.sh, docker-compose.yml and app.env with their paths, added and removed line counts and Restore buttons, next to the web-01 SSH session and its SFTP side panel" src="docs/screenshots/file-history-dark.png"></a>
      <p align="center"><b>File version history</b> for remote edits</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/screenshots/file-restore-dark.png"><img alt="Restore dialog comparing the current nginx.conf on the server with the version to restore in the default Unified view with Wrap on, showing removed and added lines, the Split / Unified / Wrap toggles, and Copy content, Save as local file…, Cancel and Restore buttons" src="docs/screenshots/file-restore-dark.png"></a>
      <p align="center"><b>Restore with a diff</b> of the current file</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/screenshots/external-edit-conflict-dark.png"><img alt="Remote file changes dialog warning that nginx.conf changed on the server, comparing the server version with the local draft from the external editor in the default Unified view with Wrap on, with Copy draft, Refresh and a disabled Save to server button" src="docs/screenshots/external-edit-conflict-dark.png"></a>
      <p align="center"><b>External editor</b> stops before overwriting server changes</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/screenshots/settings-file-versions-dark.png"><img alt="Settings dialog on Files & Transfers with the 10-category sidebar, Modified settings only filter, external editor command, Open remote files with choice, File versions section showing 4 kept versions (4.0 KiB) and Clear versions button, transfer limits, and the Settings saved footer" src="docs/screenshots/settings-file-versions-dark.png"></a>
      <p align="center"><b>Editor choice</b> and file version settings</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/screenshots/vault-locked-dark.png"><img alt="Lock screen asking for the master password, with a note that open sessions keep running in the background" src="docs/screenshots/vault-locked-dark.png"></a>
      <p align="center"><b>Encrypted vault</b> with auto-lock</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/screenshots/settings-arabic-dark.png"><img alt="Settings dialog in Arabic with a right-to-left layout, over a web-01 SSH session whose sidebar and status bar are mirrored for RTL" src="docs/screenshots/settings-arabic-dark.png"></a>
      <p align="center"><b>10 languages</b>, including Arabic (RTL)</p>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <a href="docs/screenshots/remote-desktop-dark.png"><img alt="lab-desktop connected over VNC to the live x11vnc test pattern (moving colour bars and counters), with the Session info & stats popover showing duration, 17 FPS, bandwidth, input-to-draw latency, received/applied/dropped counts, RFB frame rate, 800×600 resolution and lossless Tight quality" src="docs/screenshots/remote-desktop-dark.png"></a>
      <p align="center"><b>VNC</b> · live session stats</p>
    </td>
    <td width="50%" align="center" valign="top">
      <a href="docs/screenshots/rdp-session-dark.png"><img alt="lab-rdp connected over RDP to the live FreeRDP shadow test pattern (moving colour bars and counters), with the Session info & stats popover showing the FreeRDP 3 engine, 10 FPS, bandwidth, input-to-draw latency, frame counters, 800×600 at 100%, balanced · GFX quality and the DISP and CLIPRDR channel badges" src="docs/screenshots/rdp-session-dark.png"></a>
      <p align="center"><b>RDP</b> · embedded FreeRDP 3 session</p>
    </td>
  </tr>
</table>

## Features

### Terminal

- Tabs (with **pinning**, **reopen last closed terminal**, and `Home`/`End` navigation) and split panes in grid or main + stack layouts (up to 3×3); each pane can run its own local shell or SSH session, and layouts can be saved as **named workspaces** (`Ctrl+K`).
- **Multi-exec** with **production guardrails**: type once, send to every selected pane; red-tagged (production) panes show a top accent bar, are excluded from auto-join, and confirm risky or multi-line pastes.
- WebGL-accelerated `xterm.js` rendering, in-terminal search, clickable links, terminal path actions (open selected remote path in external editor or download via SFTP), session recording (plain text or raw ANSI).
- Local shells: anything in `/etc/shells` on Linux and macOS; PowerShell 7, Windows PowerShell, Command Prompt, Git Bash and WSL on Windows.
- Saved **serial port** (COM / `/dev/tty*`) and Telnet profiles as terminal tabs, with automatic session logging and **Expect / auto-respond triggers**.
- Automatic per-profile session logs with optional timestamps.
- **Images for AI agents over SSH**: paste a clipboard image into an SSH pane and it is uploaded to the server's `/tmp`, with its path pasted for the agent to open; the files are removed when the connection closes.
- **Keyword highlighting** (off by default): color words or regex matches in the output, with optional notifications when a background tab matches.
- **Shell integration and ZMODEM**: jump between commands with `Ctrl+Shift+Up` / `Ctrl+Shift+Down` (OSC 133), see progress (OSC 9;4) on tabs, and send or receive single files with ZMODEM in local, SSH and serial terminals.
- **AI agent status**: Claude Code, Codex, Antigravity, Gemini CLI and other OSC 7501 agents show whether they are working, waiting for you, done or failed on their tab and in the status bar. `Ctrl+Shift+A` jumps to the next waiting agent and desktop notifications cover waiting, done and error states. Closing a tab, a pane or the app while an agent is running always asks first.
- **Projects as workspaces**: project terminals share one **Projects** tab with a count badge and a dot for agents waiting for you, and the sidebar groups local terminals by git repository or folder with inline branch, ahead / behind counts and uncommitted changes on the project header (hover reveals `+` and `...` actions), merge / rebase state, linked worktrees, local port badges (`:3000`), compact agent rows with right-aligned timestamps, collapsible **Recent** projects, live drag-and-drop between panes/tabs, pinned projects (`Alt+1`–`Alt+9`), saved layout recipes, one-step worktree agents and an interactive git diff & commit dialog (branch switch, stage/unstage, two-click discard, an always-visible **Discard changes** button in the selected file header, commit, fetch/pull/push, **Unified** diff with **Wrap** on by default, **Split** optional, and send-to-agent review notes). **Open folder…** (picker or drag-and-drop) opens WSL folders in their distro, and each local terminal header shows its project and branch.

### Files

- SFTP side panel next to the shell (with automatic **SCP fallback** for devices without an SFTP subsystem), or a full local ↔ remote dual-pane file manager with folder comparison, a **sync preview**, synchronized browsing and bookmarks.
- Standalone FTP, FTPS and FTPES, S3 / S3-compatible (AWS, MinIO, …) and WebDAV / WebDAVS connections.
- Resumable transfer queue with parallel and speed limits, conflict rules and automatic retry of temporary errors; interrupted transfers are offered again on restart, SFTP / FTP transfers can be verified with **SHA-256**, SFTP uploads are flushed before replacing the target, and large SFTP uploads and concurrent downloads can use up to four channels.
- Folder follow (OSC 7), external editor round-trip, built-in text editor, remote find, **folder size calculation**, **batch rename preview**, archive / extract and recursive `chmod` / `chown`.
- **File version history**: remote files saved in the built-in or external editor keep their previous content (encrypted, on this device only), so an edit can be reviewed as a diff (Unified with Wrap on by default, Split optional) and restored from History.

### Connections

- Password, private key, OpenSSH certificates, SSH agent (including FIDO2 / YubiKey hardware keys via `ssh-agent`) and keyboard-interactive / 2FA, with optional TOTP autofill.
- ProxyJump chains, custom ProxyCommand (`cloudflared`, AWS SSM, `nc`), HTTP CONNECT and SOCKS5 proxies, local / remote / dynamic (SOCKS5 and HTTP CONNECT) port forwarding with live traffic counters.
- X11 forwarding (`-X` / `-Y`); on Windows with an X server such as VcXsrv or X410.
- Strict `known_hosts` verification with a built-in Known Hosts manager.
- Session groups (nested), favorites, color tags, linked identities and group defaults, tag-aware snippet ranking, quick connect (`user@host:port`, `ssh …`, `vnc://`, `rdp://`, `s3://`, `webdav://`), CLI arguments (`--profile`, `--sftp`, `--local`, `ssh user@host`) and OS protocol handlers (`ssh://`, `sftp://`, `telnet://`; `ftp://`, `ftps://` and `ftpes://` links are accepted as arguments), tab restore.
- **Synced vault across devices**: place `vault.xaxa` in a Syncthing / Nextcloud / iCloud / OneDrive folder and changes from other devices are merged and reloaded live. Edits and deletions sync per entry (profiles, identities, snippets, group defaults, host keys, certificate pins) with last-writer-wins timestamps and deletion tombstones kept for 90 days; no account or server is involved.

### Remote desktop

- **VNC and RDP** tabs, directly or through an SSH jump host, with Fit / 1:1 scaling, view-only mode, special keys, annotated screenshots (the **Redact** tool covers areas with a solid box) and fullscreen.
- **RDP across monitors**: one window per local monitor; remote windows can be dragged from one monitor to another.
- **RDP memory**: on Linux, freed heap pages from FreeRDP, FFmpeg and frame buffers are returned to the OS when a session ends, including failed connections, so idle memory stays near its starting value across repeated connect/close rounds.

<details>
<summary><b>Full feature reference</b></summary>

#### Terminal and workflow

- **Tabs and split panes**: pin/unpin tabs (pinned tabs stay open on **Close others**, **Close to the right** and **Close all**, and stay pinned after a session or workspace restore), reopen the last closed terminal from the tab menu, jump to first/last tab with `Home`/`End`, drag-to-reorder tabs, grid and main + stack layouts up to 3×3 (with automatic active-layout focus in the layout picker), per-pane local shells or SSH profiles, zoom a pane, move focus with the keyboard.
- **Multi-exec**: broadcast input to the selected panes; hidden panes never receive broadcast input.
- **Local shells**: any shell listed in `/etc/shells` (`zsh`, `bash`, `fish`, …) on Linux and macOS, or PowerShell 7, Windows PowerShell, Command Prompt, Git Bash and WSL distributions on Windows, with a configurable default shell. On Windows, the installer ships Microsoft's ConPTY so mouse input reaches TUI apps (vim, tmux, htop).
- **Serial and Telnet**: serial ports with custom baud rates, data bits, parity (Mark / Space on Linux and Windows), stop bits, flow control, Linux `by-id` paths, reconnect, hex view, line ending choice, local echo and line controls; Telnet sessions as terminal tabs with TTYPE, NEW-ENVIRON USER and RFC 2217 options, and AYT, IP and BRK in the terminal menu.
- **Shell integration (OSC 133)**: `Ctrl+Shift+Up` / `Ctrl+Shift+Down` jump between commands, the last command's output can be copied, and failed commands are marked.
- **Agent status (OSC 7501)**: AI agents (Claude Code 2.1.295+, Codex, Antigravity, Gemini CLI, Aider, OpenCode, Cursor Agent, Amp, Goose) report working, waiting, done, error or ready. Tabs show the most urgent state as a dot; the status bar counts waiting, working, done and failed agents across windows and opens a full agent list. `Ctrl+Shift+A` goes to the next waiting agent (including focusing other XAXA windows) and `Ctrl+Shift+Backspace` jumps back. Restored Claude Code panes offer an inline **Resume** button. Closing a tab or pane, or quitting, asks for confirmation while an agent is running (agents in other windows count too), even with close confirmation turned off; bulk close asks once.
- **Projects as workspaces**: a **Connections | Projects** switch in the sidebar with compact project headers (project name with inline branch / ahead-behind / uncommitted changes, hover-reveal `+` and `...` actions, and an extra micro-row only when merge-rebase state, concurrent-agent warnings or port chips are present). Clicking a session zooms that pane; clicking a project header shows all of its terminals side by side (single plain-terminal projects stay on one compact row). Local terminals in project space collapse into a single **Projects** tab with a count badge and a dot for blocked agents: terminals opened from the Projects sidebar go there, while **New tab in this folder** and dropping on the tab bar still make a normal tab. The tab menu has **Move to project tab**, and a single-pane project terminal can move to its own tab from its header, the row menu or by dragging it to the tab bar. Ctrl+Tab, `Alt+1`–`Alt+9` and tab moves use the merged tab strip, closing the Projects tab hides it without closing its terminals, and project placement is saved and restored with the session. Project terminals always show a header with the project name and agent state, multi-pane project tabs get a **Show only this** button, and sidebar rows show a selected-row highlight, compact single-line idle/done states with right-aligned timestamps, and per-project numbering. Live drag-and-drop moves running terminals between panes, projects and tabs without closing the shell. **Open folder…** is always in the filter row and the command palette (with recent projects), and folders can be dropped from the file manager; WSL paths (`\\wsl.localhost\<distro>`, mapped drives) open in that distro's shell at their Linux path. Local terminal headers show the project name and git branch. The project menu offers **New terminal** (`Ctrl+Enter` on the row), **Copy path**, **Show in file manager**, **Next waiting agent in project**, **Collapse all / Expand all** and **Close project terminals**; **Move to project ▸** moves a terminal from the keyboard. Collapsed headers count their agents (with a spinning dot while working), projects open only in another window are listed and focus it on click, pinned and recent projects whose folder is gone are marked **Folder not found**, the **Recent** section is collapsible, and pins, recents, recipes and colors stay in sync across windows. Includes pinned (`Alt+1`–`Alt+9`, outside the terminal) and recent projects, color labels, per-pane persistent mute, status filter chips (showing only active states, including **Done**), `project:` Command Palette actions, saved layout recipes (with explicit confirmation before running commands), local listening port chips (Linux), one-step git worktree agent creation (new or existing branches; Claude Code, Codex, Antigravity, Gemini CLI or custom command) with nested worktree grouping, real-time `.git` metadata watching, and an interactive git Changes dialog (branch switching, Fetch/Pull/Push, file filtering, stage/unstage, two-click discard, an always-visible **Discard changes** button in the selected file header, quick commit and line-level **Send to agent** feedback). Diffs start in **Unified** view with **Wrap** on (an explicit Split or no-wrap choice is kept), and the file list leaves room away from its scrollbar. App-run git commands disable repository and worktree config hooks (`hook.<name>.event`/`command`), turn off automatic maintenance, check snapshot paths before fingerprinting, and push to local repositories through a hardened receive-pack; repositories setting `core.worktree`, `gc.recentObjectsHook` or git-lfs command settings are refused, and Commit, Fetch, Pull and Push also refuse when the repository's own config sets programs git would run (`core.sshCommand`, credential helpers, signing programs and similar). Use git in the terminal for those.
- **Terminal extras**: tabs show OSC 9;4 progress; OSC 9 / OSC 777 notifications, Unicode grapheme clusters and Sixel / iTerm2 images are opt-in; apps that support mode 2031 are told when the theme changes.
- **ZMODEM**: local, SSH and serial terminals detect ZMODEM requests; press the button and pick a single file. CRC-16, files under 4 GiB; a download never replaces an existing file.
- **Session logs**: record any session by hand (plain text or raw ANSI), or turn on automatic logging per SSH / Telnet / Serial profile: every connection is written to its own `<session name>_<date>_<time>.log` in a configurable folder, with an optional `[YYYY-MM-DD HH:MM:SS]` prefix per line.
- **Keyword highlighting** (off by default): rules of words or regexes color matches in terminal output, with defaults for errors, warnings and success. A rule can also send a desktop notification when new output matches in a background tab. Copied text, logs and recordings stay unchanged.
- **Clipboard**: optional Windows-style `Ctrl+C` / `Ctrl+V` (on by default on Windows), copy on select, middle-click paste, multi-line paste confirmation (skipped when the program uses bracketed paste), opt-in OSC 52 clipboard access for remote tmux / vim, pasting clipboard images into SSH panes as uploaded files for AI agents on the server, and automatic fallback to native OS clipboard helpers (`wl-paste`/`wl-copy`/`xclip`/`xsel`) on Linux when WebKitGTK blocks Web Clipboard access.
- **Sessions**: groups and nested groups (`Staging/DB`), multi-select move and delete, sorting by name or recent use, quick connect (`host`, `host:port`, or an `ssh -p … -i … user@host` command), and tab restore on startup (can be turned off), optionally with the previous terminal output encrypted locally. Local panes reopen in their last folder (including WSL) and new split panes open in the same folder: bash, Git Bash, WSL, zsh, PowerShell and Command Prompt report their folder without editing user startup files (Linux also falls back to `/proc/<pid>/cwd`, and **Enable folder reporting** in Projects types the hook on request for shells without automatic reporting).
- **Identities and group defaults**: save a login (username, auth method, key, certificate, optional password) once as an identity and link it from many sessions; editing it updates them all, and unlinking or deleting it leaves a copy in each session. Groups can set a default username, identity, jump host and keep-alive that sessions with an empty field inherit (the login only for SSH and RDP).
- **Command palette**: `Ctrl+K` / `Ctrl+Shift+P` for sessions, tabs, snippets, terminal actions, transfers, `project:` actions, **Open folder as project…** and recent projects.
- **Snippets**: reusable commands stored in the encrypted vault; run or paste them with one click, or send a command draft to selected tabs or to tabs by profile tag.
- **Clipboard history** (`Ctrl+Alt+Shift+V`): text you copy or paste in XAXA (terminal selections, copied paths and commands, OSC 52, remote desktop) is kept encrypted with the vault key on this device, never synced or exported. Search it, copy or paste an entry again, pin it or save it as a snippet. Passwords, private keys, tokens, JWTs and one-time codes are left out, as are pastes at password prompts and text a password manager marks as concealed (pastes from other apps are not kept where that can't be checked, such as GNOME on Wayland); copied TOTP codes are cleared from the clipboard after 30 seconds. It can be turned off in Settings.

  <table>
    <tr>
      <td width="50%" valign="top">
        <a href="docs/screenshots/clipboard-history-dark.png"><img alt="Clipboard history drawer next to the web-01 SSH session and its SFTP side panel, listing copied and pasted commands and paths with their source, session and age, a pinned rsync command at the top, and buttons to expand, paste into the terminal, save as a snippet, pin or delete each entry" src="docs/screenshots/clipboard-history-dark.png"></a>
        <p align="center"><b>Clipboard history</b> with sources, pins and search</p>
      </td>
    </tr>
  </table>

- **History**: a searchable activity log of connections, sessions, snippets, file edits, settings and tabs. Every restore first shows what will change (diffs for files and snippets, Unified with Wrap on by default; passwords and keys are never shown) and asks for confirmation.
- **Themes and languages**: dark, light or follow the system; six terminal color schemes; English, Turkish, German, French, Spanish, Portuguese (BR), Russian, Indonesian, Simplified Chinese and Arabic (RTL).

#### SSH

- **Authentication**: password, private key (with passphrase; read from a file or optionally stored encrypted in the vault), OpenSSH user certificates, SSH agent, and keyboard-interactive / 2FA prompts, with optional TOTP (RFC 6238) autofill per profile.
- **ProxyJump and proxies**: jump / bastion hosts with per-hop authentication and host key verification, a custom ProxyCommand per profile (`%h`, `%p`, `%r`), HTTP CONNECT and SOCKS5 proxies (optional username and password).
- **Host keys**: strict `known_hosts` validation with SHA-256 fingerprints, key-change warnings, `@revoked` enforcement, host certificates checked against `@cert-authority` entries and a Known Hosts manager. The toolbar shows the key exchange algorithm and whether it is post-quantum.
- **Import**: `~/.ssh/config` (including `Include`, port forwards and ProxyCommand), FileZilla (`sitemanager.xml`), MobaXterm (`.mxtsessions` / `MobaXterm.ini`, read automatically on Windows), PuTTY / KiTTY (`.reg` export) and WinSCP (`WinSCP.ini`). FileZilla and MobaXterm FTP sites and MobaXterm Telnet sessions are imported too.
- **X11 forwarding**: per-profile `-X` (untrusted cookie from `xauth`) or `-Y` (trusted), also through ProxyJump; the server only gets a random fake cookie. Windows has no built-in X server: install one such as VcXsrv or X410 (configurable X11 display, default `127.0.0.1:0.0`); trusted mode is preselected there because those servers usually ship without `xauth`. On Linux, X servers listening only on the abstract socket (such as WSLg) are reached too.
- **Keys**: generate Ed25519, RSA or ECDSA keys in the app and install the public key on a server (`ssh-copy-id`). FIDO2 keys can be generated through OpenSSH; load them into the SSH agent to connect.
- **Duplicate tab**: an SSH tab can be duplicated over the same connection.
- **Per-profile options**: agent forwarding (every signature request needs confirmation), compression, keep-alive, auto-reconnect, startup commands, auto-start tunnels, color tags and favorites.
- **Dual-stack connect**: SSH, proxy, Telnet and FTP connections use Happy Eyeballs (RFC 8305), so a host with a broken IPv6 route falls back to IPv4 quickly.

#### SFTP, FTP, S3, WebDAV and file manager

- **Protocols**: SFTP over SSH, plus standalone FTP / FTPS / FTPES (passive or active mode chosen per server, or active mode forced per profile; parallel transfers over pooled connections), S3 / S3-compatible storage (custom endpoint and region, optional bucket, path-style addressing for MinIO and self-hosted servers) and WebDAV / WebDAVS (optional base path). FTP profiles can use Latin-1 file names.
- **Layouts**: side panel next to the shell, or a local ↔ remote dual-pane file manager with folder comparison, synchronized browsing and bookmarks.
- **Sync preview**: compare folders including subfolders and copy local → remote or remote → local; deleting extra items on an SFTP target needs a separate confirmation that lists them. An exclude mask (names, `*` / `?` patterns) skips matching items in both directions.
- **Folder follow (OSC 7)**: the panel follows the terminal's working directory, and you can `cd` the terminal from the file tree; SSH profiles can set up OSC 7 reporting in new bash, zsh and fish shells automatically.
- **External editor round-trip**: open remote files in your local editor over SFTP, FTP / FTPS, WebDAV or S3; saved changes are detected and uploaded back, with an optional diff review. If the file changed on the server in the meantime, the upload stops and the changes open for review instead of overwriting the server copy (WebDAV also guards the write with its ETag). FTP, WebDAV and S3 edit UTF-8 text files up to 5 MiB; SFTP also binary files up to 100 MiB.
- **Editor choice**: "Open remote files with" picks the built-in editor, the external editor or asks every time on double-click and Enter; the built-in editor can hand a file over to the external editor and asks about unsaved changes first.
- **Remote tools**: remote find, archive and extract, server-to-server copy, recursive `chmod` / `chown`, a syntax-highlighted text editor (with **Save with sudo** for files you cannot write; CRLF line endings and the BOM are preserved, and FTP, S3 and sudo saves check first whether the file changed on the server), and local file operations (create, rename, cut / copy / paste, delete to Recycle Bin / Trash).
- **Transfer queue**: resumable uploads and downloads (SFTP and FTP), per-connection parallel limits (also per profile), speed limits that the status bar can pause until restart, overwrite / newer-only / size-differs / size-differs-or-newer / rename / resume / skip rules with separate defaults for downloads and uploads, cancel all, an overall x/N progress, automatic retry of temporary server errors, plain-language error explanations with per-file failure lists, and drag-and-drop. On Windows, remote files can be dragged straight to Explorer or the desktop, which copies them while they download. Interrupted transfers of saved profiles are queued again on restart after confirmation (uploads start over; the delete step of a move is not restored).
- **Integrity checks**: compare SHA-256 checksums after SFTP and FTP / FTPS transfers. The SFTP server needs `sha256sum` or `shasum`; the FTP server needs the `HASH` command with SHA-256.
- **Large SFTP transfers**: SSH profiles can use one, two or four SFTP channels for single uploads of 64 MiB or more (default one; resumed files continue on one channel), and concurrent large SFTP downloads also scale up to four channels. SFTP flushes uploads with `fsync@openssh.com` before replacing a file when the server supports it: folder and small-file uploads flush once before the target is replaced (a failed flush discards the part and leaves the existing file untouched), and text saves or external edits flush exactly once at the end instead of on every pending read. Compatibility mode uses smaller packets and one channel. Safe relative symbolic links can be preserved in local and SFTP copies (absolute paths, traversal, links through symlinks and existing target symlinks are rejected; unreadable local symlinks are skipped while disk errors abort the transfer).
- **S3 and WebDAV**: single-file transfers (folders are skipped with a notice) that follow the speed limits and retry temporary server errors, dropped connections and transfers stalled for 60 s. S3 deletes in batches and uploads and copies large files in parts; saved HTTPS profiles can use local AWS credentials after confirmation. WebDAV checks ETags and transfers modification times where the server supports it, uploads large new files to Nextcloud in chunks, and does not overwrite a target that appeared during a move. Listings and error bodies are read with a 64 MiB cap, and metadata requests (list, stat, delete, move, text read and write, connect test) time out after 60 s when a server stops answering. SFTP and WebDAV show free space.
- **File version history**: every built-in or external editor session on a remote file becomes a "File edited" entry in History with its added / removed line counts. Restore compares the current server file with the version as a diff (**Unified** with **Wrap** on by default; **Split** is available) and warns when the file was changed by someone else, deleted, became binary, the profile now points to a different server, or only the line endings differ; a restore can itself be undone. Versions are encrypted with the vault key, kept on this device only for 30 days and can be turned off or cleared in Settings → Files & Transfers.
- **Limit notices**: the S3 listing limit, truncated remote find results and SFTP file names that cannot be decoded are reported.

#### Networking and monitoring

- **Port forwarding**: local (`-L`), remote (`-R`) and dynamic (`-D`, SOCKS5 and HTTP CONNECT) tunnels from a dedicated view with live traffic counters; tunnels can be saved to a profile and started automatically.
- **Server & local stats**: a status bar with CPU and memory for every local terminal in the window (Linux, Windows and macOS), summing each terminal's child process tree and, on Windows, the Linux processes inside WSL distros; clicking it lists every terminal with its CPU share, memory and process count and jumps to that pane. Plus remote SSH response latency, CPU, load, memory, network throughput, uptime, logged-in users, disk usage and listening TCP ports with **one-click `-L` port forwarding** for connected Linux servers, plus Containers (Docker / Podman) and Services (systemd) tabs with one-click shell and log commands.

#### Remote desktop

- **VNC**: Tight, JPEG and ZRLE encodings. With a lossy quality the screen is refreshed losslessly once it stops changing, so text stays sharp. When the server advertises single-screen resizing, pick the resolution from the toolbar. Receiving the remote clipboard is a setting; sending local text is a separate toolbar action.
- **Securing VNC**: turn on *Require TLS* in the profile (VeNCrypt 0.2, X509Vnc or X509None) or use an SSH jump host. Classic VNC password authentication does not encrypt the screen traffic. On first connect, verify the server's SHA-256 fingerprint through an independent channel. When TLS is required or a certificate was pinned before, the app never falls back to plain text.
- **RDP**: the Linux DEB, RPM and Arch packages use FreeRDP 3 when a compatible version is installed and fall back to IronRDP when the bridge cannot be loaded. Session info shows the active engine. Microphone and folder redirection need FreeRDP; view-only mode redirects neither. Sessions launched in a native FreeRDP window check the server certificate first (also through a jump host) and show the same trust prompt as embedded sessions. On Linux, freed glibc heap pages from FreeRDP, FFmpeg and frame buffers are trimmed when a session ends, including failed connections and disconnects, so idle memory stays near its starting value across repeated connect/close rounds.
- **RDP profiles (FreeRDP 3)**: security protocol (automatic, NLA only, TLS only), legacy TLS for Windows 7 / Server 2008, RD Gateway (signs in with the session credentials), printer and smart card redirection, admin (console) session, start program and load balance info. These options are also read from and written to `.rdp` files; importing one that sets a gateway, start program or device redirection shows a reminder to review it.
- **Multi-monitor RDP**: the session starts with the local monitor layout, so servers without Display Control (Windows 7, some xrdp setups) also get one window per monitor. A session that no tab, preview, recording or monitor window shows asks the server to pause frames.
- **Remote desktop settings**: invert scroll direction, and experimental GPU H.264 decoding for FreeRDP (off by default; FreeRDP's own compositor is the stable path).
- **Session info** shows P50, P95 and P99 of the time from input to the next painted frame over the last 256 samples; it is not a network round-trip measurement. Received, applied and dropped counts refer to display queue messages, and one frame can span several messages.
- **SSH jump host**: VNC and RDP connections can be tunnelled through a saved SSH profile in memory, without opening a local port.
- **Toolbar**: Fit / 1:1 scaling, view-only mode (enforced in the backend), special keys (Ctrl+Alt+Del, Super / Win), screenshot to PNG with an annotator (its **Redact** tool covers an area with a solid box rather than pixelating it, because pixelated text can be recovered) and fullscreen. `Ctrl+Alt+Home` releases the keyboard.

#### Desktop integration

- **Settings**: 10 searchable categories with `Enter`-to-focus, a **Modified settings only** filter showing `current → default` values with per-setting and per-category reset, save-status feedback with corrupt-storage backup and one-click retry, multi-window sync, and import previews that require explicit confirmation for sensitive changes while keeping machine-specific and security preferences intact.
- **Accessibility, RTL and locales**: shortcut handlers across dialogs, editors and filters ignore keystrokes during IME composition, expand/collapse controls expose `aria-expanded`, Server Stats tabs use roving tab focus with arrow keys (mirrored in RTL), and the home tagline and editor labels are translated in all 10 languages.
- Autostart at login, start minimized to the tray, close to tray (with dynamic Linux D-Bus tray detection), window-state persistence.
- Native notifications for the terminal bell, finished transfers, disconnects, AI agents in background tabs that start waiting for you, and commands of 10 s or more finishing in background tabs (when the shell emits OSC 133 marks); bursts are sent as one notification. A tab's **Notify me** menu watches it for new output, 30 s of silence or the end of a command, and the taskbar can flash on the bell. Notifications can be muted per tab from the Projects view.
- Optional, signed in-app updates (see [Security model](#security-model)).
- Screenshot protection: hides window contents from screen capture on Windows and macOS (including open RDP secondary monitor windows).

</details>

## How it compares

| | XAXA Terminal | MobaXterm | Termius | Tabby | WindTerm | Electerm | PuTTY + WinSCP |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Open source | MIT | No (freeware EULA) | — | MIT | Partial (Apache-2.0) | MIT | MIT + GPLv3 |
| Windows / Linux / macOS | ✅ / ✅ / ✅ | Windows | ✅ / ✅ / ✅ | ✅ / ✅ / ✅ | ✅ / ✅ / ✅ | ✅ / ✅ / ✅ | Windows ¹ |
| SFTP file browser | ✅ | ✅ | ✅ | Plugin | ✅ | ✅ | ✅ (WinSCP) |
| FTP / FTPS | ✅ / ✅ | ✅ / — | — | — | — | — | ✅ / ✅ (WinSCP) |
| Telnet / serial | ✅ / ✅ | ✅ / ✅ | ✅ / ✅ | ✅ / ✅ | ✅ / ✅ | ✅ / ✅ | ✅ / ✅ (PuTTY) |
| Local shell tabs | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | — |
| Credential storage | Master-password vault | Master password | Encrypted vault | Encrypted container | Local vault | Local / WebDAV | Master password (WinSCP) |
| Cloud sync | BYO-Sync (no account) | — | Paid plans | — | — | GitHub / WebDAV | — |
| RDP / VNC | ✅ | ✅ | — | — | — | ✅ | — |
| Runtime | Tauri (system WebView) | Native | Electron | Electron | C++ / Qt | Electron | Native |

— means the vendor's official pages do not state it (checked December 2026). ¹ PuTTY also runs on Unix; WinSCP is Windows-only.

## Install

Pre-built packages for every release are on the [Releases](https://github.com/kilicberkay/XAXA-Terminal/releases) page.

| Platform | Package | How to install |
| --- | --- | --- |
| Windows (x64) | `XAXA.Terminal_<version>_x64-setup.exe` | Run the installer (per-user, no administrator rights). |
| Windows Portable (x64) | `XAXA.Terminal_<version>_x64-portable.zip` | Unzip anywhere (including USB) and run `xaxa-terminal.exe`; the vault and history stay in a `data/` folder next to it. |
| macOS 10.15+ (Apple Silicon / Intel) | `XAXA.Terminal_<version>_aarch64.dmg` / `_x64.dmg` | Open the disk image and drag **XAXA Terminal** to **Applications**. |
| Debian / Ubuntu | `XAXA.Terminal_<version>_amd64.deb` | `sudo apt install ./XAXA.Terminal_<version>_amd64.deb` |
| Fedora / openSUSE | `XAXA.Terminal-<version>-1.x86_64.rpm` | `sudo dnf install ./XAXA.Terminal-<version>-1.x86_64.rpm` or `sudo zypper install ./…rpm` |
| Any Linux (x86_64) | `XAXA.Terminal_<version>_amd64.AppImage` | `chmod +x XAXA.Terminal_*.AppImage && ./XAXA.Terminal_*.AppImage` |
| Arch Linux | `PKGBUILD` (+ `SRCINFO`) attached to each stable release | Download `PKGBUILD` into an empty directory and run `makepkg -si`. |
| macOS (Homebrew) | [`kilicberkay/tap`](https://github.com/kilicberkay/homebrew-tap) cask | `brew install --cask kilicberkay/tap/xaxa-terminal`. |

Scoop (`xaxa-terminal.json`) and Winget (`kilicberkay.XAXATerminal*.yaml`) manifests are attached to each release, but are not published in a Scoop bucket or the Winget repository yet.

> [!IMPORTANT]
> Packages are not OS code-signed yet (no Authenticode, no Apple notarization). Windows SmartScreen may warn on first run: choose **More info → Run anyway**. On macOS, if Gatekeeper blocks the app, run:
> ```sh
> xattr -dr com.apple.quarantine "/Applications/XAXA Terminal.app"
> ```
> Every release ships `SHA256SUMS.txt` and a GitHub build provenance attestation, so you can verify downloads. Windows code signing through [SignPath.io](https://signpath.io/) (certificate by [SignPath Foundation](https://signpath.org/)) is prepared but not active yet; see the [code signing policy](docs/CODE_SIGNING.md).

> [!NOTE]
> In-app updates work for the Windows installer, macOS and the AppImage, and are verified with the project's minisign key. Installs from `.deb`, `.rpm`, the `PKGBUILD` or the portable zip do not self-update; install the newer package instead.

## Security model

XAXA Terminal keeps credentials and infrastructure metadata on your machine. Details and reporting: [SECURITY.md](SECURITY.md).

| Aspect | Implementation |
| --- | --- |
| Accounts, cloud, telemetry | None. No backend server, no analytics, no crash reporting. |
| Vault encryption | Argon2id (64 MiB, t=3, p=1) key derivation + XChaCha20-Poly1305 AEAD with a random salt, a fresh 24-byte nonce per write and header AAD. |
| Memory hygiene | The master password is never written to disk; keys and decrypted vault contents are zeroized when the vault locks. |
| Private keys | By default only the file path is stored. A key you import or paste into a profile is stored inside the encrypted vault. |
| Remember on this device | Off by default. When enabled, the derived vault key (never the password) is stored in the OS keychain so the vault opens at startup; anyone signed in to your OS account can then open it. |
| Imports and repositories | Imported profiles never inherit a local group's login, identity or jump host. Importing an exported vault drops startup commands, tunnels, ProxyCommand, expect rules, the RDP start program, shared folders and printer, microphone and smart card redirection (sync between your own devices keeps them). Imported `known_hosts` lines (plain or hashed) that conflict with `~/.ssh/known_hosts` are refused. App-run git commands disable repository/worktree config hooks (`hook.<name>.event`/`command`), automatic maintenance and `core.untrackedCache`; pushes to local repositories use a hardened receive-pack, repositories setting `core.worktree`, `gc.recentObjectsHook` or git-lfs command settings are refused, snapshot fingerprints validate every path before reading, and Commit/Fetch/Pull/Push refuse repositories whose own config sets programs git would run (`core.sshCommand`, credential helpers, signing programs and similar). |
| Updates | Update checks against GitHub Releases are opt-in (**Settings → About & Updates**); packages are verified against the embedded minisign public key before installation. |
| Local diagnostics | Windows only: the first two minutes of startup are logged to `%LOCALAPPDATA%\com.xaxa.terminal\logs\startup.log`. It never leaves your machine. |

<details>
<summary><b>Where data is stored</b></summary>

The vault file `vault.xaxa` lives in:

- **Linux:** `~/.config/com.xaxa.terminal/`
- **Windows:** `%APPDATA%\com.xaxa.terminal\`
- **macOS:** `~/Library/Application Support/com.xaxa.terminal/`

You can move it to a folder of your choice (for example a synced directory you control). Non-sensitive UI preferences (theme, font size, language, recent sessions and open tabs for restore — profile IDs, local shells and serial / Telnet targets, never passwords), the transfer log, the pending transfer queue and named workspaces are stored in the WebView's `localStorage`. If the vault folder is not available (for example a drive that is not mounted), XAXA says so and changes nothing in it; you can try again or use the default folder instead. Switching to a folder that already has another vault asks first. Resetting the vault also removes the transfer log and the saved workspaces.

</details>

> [!WARNING]
> A forgotten master password cannot be recovered. Keep encrypted backups with **Settings → Security & Vault → Encrypted export**.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `Ctrl+K` (outside the terminal) / `Ctrl+Shift+P` | Command palette |
| `Ctrl+Shift+T` | New local terminal tab |
| `Ctrl+Shift+W` | Close the active tab |
| `Ctrl+Shift+X` | Close the focused pane |
| `Ctrl+Shift+Y` | Reopen the last closed tab |
| `Ctrl+Shift+F2` | Rename the tab |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | Next / previous tab |
| `Ctrl+Shift+PageUp` / `Ctrl+Shift+PageDown` | Move the tab left / right |
| `Ctrl+1` – `Ctrl+9` | Go to tab 1–9 (outside the terminal) |
| `Ctrl+Alt+1` – `Ctrl+Alt+9` | Go to tab 1–9 (also inside the terminal) |
| `Ctrl+Shift+D` / `Ctrl+Shift+O` | Split the active pane right / down |
| `Ctrl+Shift+Z` | Zoom / restore the focused pane |
| `Ctrl+Alt+Arrow` | Move focus between panes |
| `Ctrl+Shift+C` / `Ctrl+Shift+V` | Copy / paste in the terminal |
| `Ctrl+Alt+Shift+V` | Clipboard history (also inside the terminal) |
| `Ctrl+Shift+F` | Search in the terminal |
| `Ctrl+Shift+Up` / `Ctrl+Shift+Down` | Jump to the previous / next command (shells with OSC 133 marks) |
| `Ctrl+Shift+A` | Go to the next agent waiting for you |
| `Ctrl+Shift+Backspace` | Jump back from the agent |
| `Alt+1` – `Alt+9` | Jump to pinned project 1–9 (outside the terminal) |
| `Ctrl+B` | Toggle the sidebar (outside the terminal) |
| `Ctrl+Shift+B` | Toggle the SFTP side panel on SSH tabs; the sidebar on other tabs |
| `Ctrl+=` / `Ctrl+-` / `Ctrl+0` | Bigger / smaller / reset terminal font |
| `Ctrl+,` | Settings |
| `Ctrl+Shift+H` | Show keyboard shortcuts |
| `Ctrl+Shift+L` | Lock the vault |

<details>
<summary>More shortcuts and macOS notes</summary>

| Shortcut | Action |
| --- | --- |
| `Ctrl+Click` | Open a link in the terminal |
| `Ctrl+Enter` | New terminal in the focused project row (Projects view) |
| `Ctrl+S` / `Ctrl+F` | Save / find in the built-in editor |
| `Ctrl+F` or `/` · `F2` · `F5` | Filter · rename · refresh in the file manager |
| `Ctrl+Alt+Home` | Release the keyboard from a VNC / RDP tab |

App shortcuts can be reassigned in **Settings → Shortcuts** (with conflict detection and one-click **Replace**), except `Alt+1` – `Alt+9` (pinned projects), which are fixed. Shortcut handling ignores keystrokes during IME composition. On macOS, use `Cmd` instead of `Ctrl` for copy/paste/search (`⌘C`/`⌘V`/`⌘F`), `⌘Click`, `⌘+Wheel` zoom and most app shortcuts (`⌃Tab` / `⌃⇧Tab` keep `Control` so they don't clash with the OS app switcher, and pane focus / `Ctrl+Alt+1` – `Ctrl+Alt+9` support both `Ctrl+Alt` and `Cmd+Alt`); `Cmd+B`, `Cmd+K` and `Cmd+1` – `Cmd+9` work inside the terminal too, and left/right Option keys can be configured as Meta independently.

</details>

## Build from source

**Prerequisites:** [Node.js](https://nodejs.org/) LTS, [Rust](https://rustup.rs/) (stable) and the Tauri 2 system dependencies:

<details>
<summary>Linux, Windows and macOS dependencies</summary>

- **Debian / Ubuntu**
  ```sh
  sudo apt install build-essential pkg-config libwebkit2gtk-4.1-dev libssl-dev libxdo-dev libayatana-appindicator3-dev librsvg2-dev patchelf
  ```
- **Fedora**
  ```sh
  sudo dnf install webkit2gtk4.1-devel openssl-devel libxdo-devel libappindicator-gtk3-devel librsvg2-devel patchelf
  sudo dnf group install "c-development"
  ```
- **Arch Linux**
  ```sh
  sudo pacman -S --needed base-devel webkit2gtk-4.1 openssl xdotool libappindicator-gtk3 librsvg patchelf
  ```
- **Windows:** Microsoft C++ Build Tools (*Desktop development with C++*) and WebView2.
- **macOS:** Xcode Command Line Tools (`xcode-select --install`).

</details>

```sh
npm ci
npm run tauri dev     # development build with hot reload
npm run tauri build   # release bundles in src-tauri/target/release/bundle/
```

Checks and tests are described in [CONTRIBUTING.md](CONTRIBUTING.md). The Docker protocol lab, memory/stability soak, platform smoke tests and release gate are documented in [docs/PLATFORM_TESTING.md](docs/PLATFORM_TESTING.md).

## Contributing

Bug reports, translations and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md) first, and report vulnerabilities privately as described in [SECURITY.md](SECURITY.md). Release notes are in [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE) © 2026 Berkay KILIÇ
