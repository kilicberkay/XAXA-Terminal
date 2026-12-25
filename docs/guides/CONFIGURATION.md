# Configuration

All preferences are managed inside **Settings** (`Ctrl+,` / `⌘,`), organized into **10 searchable categories**:

1. **General** — UI theme (`light`, `dark`, `system`), language (10 locales including RTL), startup behavior, tab restore, system tray, autostart.
2. **Terminal** — Color scheme (6 presets), font family & size, WebGL renderer toggle, scrollback size, bell style, copy-on-select, right-click paste, Windows `Ctrl+C`/`Ctrl+V`, macOS Option-as-Meta, OSC 52 clipboard policy (`off` / `write` / `readwrite`), Sixel/iTerm2 images, Unicode graphemes, keyword highlighting rules, session logging.
3. **Connections** — Default keep-alive, reconnect policy, SSH/proxy defaults, Quick Connect behavior.
4. **Remote Desktop** — VNC/RDP scaling defaults, scroll inversion, experimental FreeRDP GPU H.264 toggle.
5. **Files & Transfers** — Default remote file open behavior (built-in editor / external editor / ask), external editor command, parallel transfer limit (1–10), download/upload KiB/s speed limits, separate overwrite policies for uploads & downloads, file version history toggle & storage usage.
6. **Security & Vault** — Master password change, auto-lock timeout (default 15 min), OS keyring ("Remember on this device"), vault directory path / BYO-Sync location, screenshot protection (Windows/macOS), encrypted vault export/import, clipboard history toggle.
7. **Notifications** — Bell, finished transfer, disconnect, background long-command (≥ 10 s via OSC 133), and AI agent waiting/done/error notifications.
8. **Shortcuts** — Live key recorder for all 33 rebindable shortcuts with conflict detection and one-click swap.
9. **Backup & Restore** — Export and import UI settings as JSON with a diff preview, or reset them. Sessions from other clients are imported from the sidebar.
10. **About & Updates** — Version, opt-in signed update checks, release notes, license info.

Use the **Search** box (`Enter` to jump to match) or toggle **Modified settings only** to inspect `current → default` values and reset individual settings or entire categories.

## Themes & Locales

- **UI Themes**: `dark`, `light`, `system`.
- **Terminal Color Schemes (6)**:
  - **XAXA Default** (Ink `#0E0E12` dark / Obsidian `#17171D` light, Signal Pink `#F74A87` cursor)
  - **Dracula**, **Nord**, **Catppuccin**, **One Dark**, **Gruvbox**
- **Bundled Typography**: Geist Variable and Geist Mono Variable (`@fontsource-variable/geist` & `@fontsource-variable/geist-mono`, OFL-1.1) — loaded locally with zero CDN requests.
- **Languages (10)**: English (`en`), Turkish (`tr`), German (`de`), French (`fr`), Spanish (`es`), Portuguese BR (`pt-BR`), Russian (`ru`), Indonesian (`id`), Simplified Chinese (`zh-CN`), and Arabic (`ar`, full right-to-left layout).

## Where Data Is Stored

| Data | Storage Location | Encrypted? | Synced / Exported? |
| --- | --- | :---: | :---: |
| **Vault (`vault.xaxa`)** — profiles, secrets, identities, group defaults, snippets, `known_hosts`, TLS cert pins | Linux: `~/.config/com.xaxa.terminal/`<br>Windows: `%APPDATA%\com.xaxa.terminal\`<br>macOS: `~/Library/Application Support/com.xaxa.terminal/`<br>Portable: `<exe_dir>/data/`<br>(or custom BYO-Sync folder) | Yes (Argon2id + XChaCha20-Poly1305) | Yes (BYO-Sync & Encrypted Export) |
| **Device-local databases** — `history.xaxa`, `clipboard.xaxa`, `scrollback.xaxa`, `versions/` | OS app config directory (or portable `<exe_dir>/data/`; never moved into a custom BYO-Sync vault folder) | Yes (same vault key) | **Never** (device-local only) |
| **UI preferences & workspaces** — theme, font size, language, tab restore IDs (never secrets), transfer log | System WebView `localStorage` | No (non-sensitive UI state only) | Settings JSON export (guarded) |
| **Windows startup diagnostics** | `%LOCALAPPDATA%\com.xaxa.terminal\logs\startup.log` (start and every time a window is shown) | No (local file only) | Never |

## Bring-Your-Own Sync (BYO-Sync)

Point **Settings → Security & Vault → Vault location** to any folder synced by **Syncthing**, **Nextcloud**, **iCloud Drive**, **OneDrive**, or a private Git repo:

- XAXA polls `vault.xaxa` every 5 seconds for external changes.
- Changes from other devices merge per entry using **last-writer-wins (LWW)** timestamps and **90-day deletion tombstones** — no central account or cloud server is involved.
- If the custom folder is temporarily unmounted, XAXA notifies you without modifying or overwriting anything.

## Safe Settings JSON Import

Importing a settings JSON file runs through `guardImport`, which previews every diff and **never** alters execution, local path, network, or clipboard-permission preferences (`KEPT_ON_IMPORT`). Security locks and confirmations can only be made stricter on import unless explicitly reviewed.
