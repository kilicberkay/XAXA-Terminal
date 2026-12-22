# XAXA Terminal Documentation

Complete technical documentation for **XAXA Terminal v0.9.37** — verified directly against the source code and release artifacts.

## User Guides

| Guide | Topics Covered |
| --- | --- |
| [Getting Started](guides/GETTING_STARTED.md) | First launch, creating the encrypted vault, quick connect, importing existing sessions |
| [Installation](guides/INSTALLATION.md) | Windows, macOS & Linux installers, package managers, SHA-256 & SLSA verification, portable mode, updater |
| [Supported Platforms](guides/PLATFORMS.md) | Verified Linux, macOS, and Windows capabilities and honest platform differences |
| [Supported Protocols](guides/PROTOCOLS.md) | SSH, SFTP/SCP, FTP/FTPS/FTPES, S3, WebDAV, VNC, RDP (IronRDP & FreeRDP 3), Telnet, Serial, Local PTY, ZMODEM, Wake-on-LAN |
| [Session & Workspace Management](guides/SESSION_MANAGEMENT.md) | Folders, identities, group defaults, split panes, multi-exec, port forwarding, Projects & Agent Cockpit |
| [Configuration](guides/CONFIGURATION.md) | Settings categories, themes, fonts, 10 locales (+ RTL), BYO-Sync vault, data locations |
| [Keyboard Shortcuts](guides/KEYBOARD_SHORTCUTS.md) | Full shortcut map for Linux, Windows, and macOS, custom keybindings, IME behavior |

## Architecture, Security & Performance

| Document | Topics Covered |
| --- | --- |
| [System Architecture](architecture/ARCHITECTURE.md) | Tauri 2 + Rust + Svelte 5 architecture, 295 IPC commands, protocol engines, window roles |
| [Security Model](guides/SECURITY_MODEL.md) | Argon2id + XChaCha20-Poly1305 vault, memory hygiene, `guard_locked`, `known_hosts`, TLS pinning, import & git hardening |
| [Benchmarks & Performance](benchmarks/BENCHMARKS.md) | Measured v0.9.34 startup, memory/soak, terminal flood, SFTP/FTP throughput, package sizes & raw data |
| [Code Signing Policy](CODE_SIGNING.md) | SignPath.io Windows signing policy and current release verification steps |

## Development, Testing & Troubleshooting

| Document | Topics Covered |
| --- | --- |
| [Development & Build Setup](guides/DEVELOPMENT.md) | Prerequisites, running from source, building bundles, unit tests, Docker protocol lab & E2E UI tests |
| [Platform Testing & Release Gate](PLATFORM_TESTING.md) | Automated CI matrix, Docker lab, memory soak thresholds, manual OS checklists |
| [Troubleshooting & FAQ](guides/TROUBLESHOOTING.md) | SmartScreen/Gatekeeper, FreeRDP 3 detection, Wayland tray/clipboard, X11, WebGL, common questions |
| [Known Limitations](guides/KNOWN_LIMITATIONS.md) | Explicit architectural boundaries and platform-specific limitations verified in code |
| [Contributing](../CONTRIBUTING.md) | Coding guidelines, localization, commit style, PR checklist |
| [Historical Audits (v0.9.0–v0.9.1)](audit/README.md) | Early baseline audits preserved for engineering history |

## Machine-Readable Product Metadata

- [product-manifest.json](product-manifest.json) — Structured product, protocol, asset, release, and benchmark manifest for website and tooling integration.
