# Changelog

All notable changes to XAXA Terminal are documented in this file.

## [0.7.0]

- **Desktop OS Integration**:
  - Launch on system startup (`tauri-plugin-autostart`) and no-flash start minimized to system tray (`--autostart`, `--minimized`, `--tray`).
  - Automatic window size, position, and maximized state persistence (`tauri-plugin-window-state`).
  - Background silent signed update downloads (`autoDownloadUpdates`) and automatic external package-manager detection on non-AppImage Linux installs.
  - Privacy-first native OS notifications (`tauri-plugin-notification`) for background SSH disconnects, completed SFTP transfers, and rate-limited terminal bells.
- **Privacy-First Sync & Security**:
  - Custom Vault Folder support (`vault_location_get` / `vault_location_set`) for zero-cloud BYO sync via Syncthing, Nextcloud, iCloud, or Git, with automatic external-change merging on save.
  - Encrypted Vault TOTP (RFC 6238 SHA-1) 2FA secret storage & live code generation (`totp_set` / `totp_clear` / `totp_code`) with Base32 and `otpauth://` URI parsing.
  - Persistent SFTP resume across app restarts (`sftp-parts.json`) and automatic `~/.ssh/id_*` default key discovery (`ssh_default_keys`).
- **Performance & UX**:
  - SFTP 1 MiB transfer buffer for true multi-packet pipelining, 64 KiB local PTY read buffer, zero-reallocation SSH output flush, cached Linux D-Bus tray availability check, and `ContextMenu` decoupled from `file-manager`.
  - Full Local File Manager CRUD (`fs_mkdir`, `fs_rename`, `fs_remove`, `fs_read_text`, `fs_write_text`) with `/` filter shortcut, type-ahead jump, and fixed virtualized scroll-to-row.
  - Terminal `@xterm/addon-unicode11` wide emoji/CJK/Nerd Font support, configurable `lineHeight`, `screenReaderMode`, macOS `macOptionIsMeta`, visual/audible `bellStyle`, optional live tab close confirmation (`confirmCloseTab`), double-click/`F2` tab rename, persisted pane split ratios & zoom, and expanded Command Palette actions.
- **Quality & CI**:
  - Added `npm audit` and `cargo-deny` to `release.yml` preflight, fixed `e2e-ui` focus flake (`silindi-42`), localized remaining Rust error strings, and added unit tests for `shell_quote`, `keygen` pubkey validation, `fs_local` CRUD, RFC 6238 TOTP, `LayoutPicker`, and `launchItems`.

## [0.6.0]

- **Terminal & Pane Layouts**: Grid pane layouts (up to 3×3 and main+stack) with an interactive hover Layout Picker, smart pane hiding when switching to a smaller layout, and per-pane independent sources (open different local shells or SSH profiles in each pane).
- **Local Shells**: Automatic detection of WSL distributions, PowerShell 7 (`pwsh`), and Git Bash on Windows, plus a configurable Default Shell setting.
- **Branding & Theme**: New XAXA pink logo pack across desktop icons and favicon, Linux `.desktop` WM icon support, dark terminal panes & lock screen in Light mode, and WCAG AA (4.5:1) minimum contrast in the default light theme.
- **Reliability & Networking**:
  - Dedicated non-blocking writer thread and `spawn_blocking` launch for local PTYs so slow/sleeping processes never stall the async runtime.
  - SFTP uploads and remote-to-remote copies now preserve and rebind `.part` state across disconnects and pane reconnects (`transfer_rebind_conn`), preventing orphan `.part` files.
  - Automatic reconnection for pane-owned SSH connections, concurrent `connectProfile` deduplication, early `term-exit` race handling, and `dstConnId` cleanup in transfer queues.
  - Multi-hop `ProxyJump` password routing fix (outermost-first), OpenSSH-compatible `HostKeyAlgorithms` preference to prevent false algorithm-mismatch MITM warnings, accurate unsupported-auth error reporting, PTY `IUTF8` mode, `ExitSignal` handling, and `-R` remote forwarding concurrency cap.
- **Security & Data Integrity**:
  - Single-instance desktop lock (`tauri-plugin-single-instance`) prevents concurrent instances from overwriting vault changes or cleaning up active external edit sessions.
  - Vault import now strips `forward_agent` and respects `~/.ssh/known_hosts` to prevent host key overrides; vault unlock no longer falls back to stale `.bak` on format/payload version mismatches; vault reset preserves backups safely on rename failure.
  - External edit upload size-check without silent truncation, symlink refusal on session log creation, and pre-open regular-file check to avoid blocking on FIFOs/devices.
- **UI, UX, Accessibility & i18n**:
  - Built-in Text Editor remote conflict detection (`err.editor.conflict`) with Reload / Overwrite actions, plus `Shift+Tab` keyboard escape.
  - Virtualized File Manager list rendering & debounced filtering for large directories, plus focus restoration after path Enter and tab rename.
  - Tightened OSC 52 clipboard read to focused panes only, debounced `copyOnSelect`, improved `LayoutPicker` ARIA attributes, and live re-checking in `updates.checkNow()`.
  - Added 14 missing translation keys across all 10 locales (`ar`, `de`, `en`, `es`, `fr`, `id`, `pt-BR`, `ru`, `tr`, `zh-CN`) and an automated i18n key-existence test.

## [0.5.0]

- **SSH & Networking**: Multi-hop `ProxyJump` chaining (up to 5 hops with cycle detection), SSH Agent Forwarding (`-A`, strictly blocked on jump hops), configurable per-profile KeepAlive intervals, and SSH compression (`-C`).
- **SFTP**: Zero-disk streaming remote-to-remote SFTP copy (`sftp_remote_copy`), recursive `chmod -R` and `chown` (symlink-safe), and symlink inspection/creation (`sftp_readlink` / `sftp_symlink`).
- **Terminal & UX**: Privacy-first OSC 52 clipboard support (`off` / `write` / `readwrite`, default `off`), refined minimalist Lock Screen, macOS `Cmd+C/V/F` terminal shortcuts, `Ctrl+Shift+B` side-panel toggle, multiline paste focus trap, Command Palette focus restoration, and improved ARIA accessibility.
- **Performance**: Offloaded blocking crypto/disk/keychain commands to `spawn_blocking` + `tokio::time::sleep`, 8 ms SSH output batching, active-tab-only WebGL lifecycle (≤4 live contexts), `Intl` formatter caching, line-cached syntax highlighting with undo-preserving `Tab`, mtime-guarded external edit watcher & streaming uploads, and Rollup chunk splitting.
- **Security & Reliability**: Fixed host-key algorithm-switch MITM downgrade, hardened vault import `known_hosts` merge against hashed/case/wildcard injection, fixed PuTTY `.reg` UTF-8 slicing panic, guarded Windows `.cmd`/`.bat` editor launches, fixed SFTP disconnect pause/resume state machine, `-R` ephemeral port 0 race, loopback-only unauthenticated SOCKS5, and full cleanup on app exit & PTY close.
- **CI/CD & Packaging**: Added `CHANGELOG.md`-driven release notes, `cargo-deny`, pre-release verification gate, `SHA256SUMS.txt` & SLSA build provenance, faster cached CI & Docker E2E, NSIS Indonesian language support, and English Linux package metadata.

## [0.4.0]

- **Power-user features**: Profile color tags, favorites, startup commands, saved auto-start tunnels, serial port terminal, SSH key generator, FileZilla XML & MobaXterm importers, and optional OS keychain "Remember on this device" vault unlock.
- **UX & UI**: Categorized settings with search, Command Palette (`Ctrl+K` / `Ctrl+Shift+P`), fixed breadcrumb overflow in File Manager, responsive Port Forwarding & Home layouts, native top-layer `<dialog>` Command Palette, improved keyboard navigation & contrast.
- **Security & Reliability**: Eliminated Windows URL shell injection (`rundll32`), hardened vault import (`known_hosts` & auto-run stripping, KDF cap), bound saved secrets to profile host/port/user, UNC `key_path` rejection, hashed `known_hosts` (`|1|`) support, SFTP owner/permission preservation & atomic fallback, cooperative folder transfer cancellation, non-blocking session logging, and multi-exec isolation for newly opened tabs.
- **i18n**: Completed 116+ missing translations across all 8 non-TR/EN locales (`ar`, `de`, `es`, `fr`, `id`, `pt-BR`, `ru`, `zh-CN`) and proper pluralization across all 10 locales.

## [0.3.0]

- SFTP dosya yöneticisinde yerel ve uzak dosyaları yan yana görüntüleyin, sürükleyip bırakın ve aktarım öncesinde kaynak ile hedefi kontrol edin.
- Klasörleri karşılaştırın, iki panelde eşzamanlı gezinin ve sık kullandığınız konumları yer imlerine ekleyin.
- Aktarımları duraklatın, sürdürün, yeniden deneyin ve kuyruk sırasını değiştirin. Eşzamanlı aktarım sayısını ve hız sınırlarını ayarlayın.
- Hedefte aynı adlı bir dosya varsa üzerine yazma, yeni adla kaydetme veya yarım kalan aktarımı sürdürme seçeneklerini kullanın.
- Dosya silme ve izin değiştirme işlemleri arka planda çalışır.
- Terminal uygulamanın açık ve koyu temasını izler. Terminal ve sekmeler için sağ tık menüleri eklendi.
- Windows kurulumunda MSI paketinin yerini NSIS tabanlı `setup.exe` aldı.
