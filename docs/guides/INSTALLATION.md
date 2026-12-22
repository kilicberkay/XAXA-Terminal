# Installation

Pre-built packages for every release are published on [GitHub Releases](https://github.com/kilicberkay/xaxa-terminal/releases/latest); the v0.9.38 assets are listed on the [v0.9.38 release page](https://github.com/kilicberkay/XAXA-Terminal/releases/tag/v0.9.38) alongside `SHA256SUMS.txt`.

## Pre-built packages (v0.9.38)

| Platform | Artifact | Size (v0.9.37) | Install Method |
| --- | --- | ---: | --- |
| **Windows (x64)** | `XAXA.Terminal_0.9.38_x64-setup.exe` | 6.77 MiB (7,100,022 B) | Run installer (per-user, no admin required; bundles ConPTY) |
| **Windows Portable (x64)** | `XAXA.Terminal_0.9.38_x64-portable.zip` | 8.88 MiB (9,314,279 B) | Extract anywhere (incl. USB) and run `xaxa-terminal.exe` |
| **macOS Apple Silicon** | `XAXA.Terminal_0.9.38_aarch64.dmg` | 8.87 MiB (9,303,221 B) | Open `.dmg` and drag **XAXA Terminal** to **Applications** |
| **macOS Intel** | `XAXA.Terminal_0.9.38_x64.dmg` | 9.51 MiB (9,969,150 B) | Open `.dmg` and drag **XAXA Terminal** to **Applications** |
| **macOS (Homebrew)** | `kilicberkay/tap/xaxa-terminal` | — | `brew install --cask kilicberkay/tap/xaxa-terminal` |
| **Debian / Ubuntu (x64)** | `XAXA.Terminal_0.9.38_amd64.deb` | 10.12 MiB (10,616,354 B) | `sudo apt install ./XAXA.Terminal_0.9.38_amd64.deb` |
| **Fedora / openSUSE (x64)** | `XAXA.Terminal-0.9.38-1.x86_64.rpm` | 10.13 MiB (10,622,563 B) | `sudo dnf install ./XAXA.Terminal-0.9.38-1.x86_64.rpm` |
| **Any Linux (x86_64)** | `XAXA.Terminal_0.9.38_amd64.AppImage` | 84.15 MiB (88,242,680 B) | `chmod +x XAXA.Terminal_*.AppImage && ./XAXA.Terminal_*.AppImage` |
| **Arch Linux** | `PKGBUILD` + `SRCINFO` (attached to release) | — | Download `PKGBUILD` into an empty directory and run `makepkg -si` |

### Package manager manifests attached to releases

- **Homebrew**: Automatically synced to [`kilicberkay/homebrew-tap`](https://github.com/kilicberkay/homebrew-tap) on stable releases (`xaxa-terminal.rb` is also attached directly to the release).
- **Scoop & Winget**: `xaxa-terminal.json` and `kilicberkay.XAXATerminal*.yaml` manifests are generated and attached to each stable release, though not yet published in an official Scoop bucket or the community Winget repository.

## Enabling embedded FreeRDP 3 on Linux

The Linux `.deb`, `.rpm`, and Arch packages bundle the thin runtime bridge (`/usr/lib/xaxa-terminal/libxaxa_freerdp.so`), which dynamically loads system `libfreerdp3` when installed and falls back automatically to pure-Rust **IronRDP** otherwise:

- **Debian / Ubuntu 24.04+**: `sudo apt install libfreerdp3-3 libfreerdp-client3-3 libwinpr3-3`
- **Fedora**: `sudo dnf install freerdp-libs`
- **Arch Linux**: `sudo pacman -S freerdp`

The official macOS `.dmg` does not bundle the FreeRDP 3 bridge and uses pure-Rust **IronRDP**; the bridge is available only in source builds that compile `libxaxa_freerdp` against a local FreeRDP 3 installation.

## Verifying downloads

> [!IMPORTANT]
> Releases are **not OS code-signed yet** (no Windows Authenticode signature, no Apple notarization). Windows SmartScreen may show a warning on first launch — select **More info → Run anyway**. On macOS, if Gatekeeper blocks the unsigned app, run:
> ```sh
> xattr -dr com.apple.quarantine "/Applications/XAXA Terminal.app"
> ```
> See [docs/CODE_SIGNING.md](../CODE_SIGNING.md) for the SignPath.io code-signing roadmap.

Every release ships cryptographic verification artifacts:

### 1. Verify SHA-256 checksum

Download `SHA256SUMS.txt` alongside your installer and run:

```sh
# Linux / macOS
sha256sum -c SHA256SUMS.txt --ignore-missing

# Windows (PowerShell)
Get-FileHash .\XAXA.Terminal_0.9.38_x64-setup.exe -Algorithm SHA256
```

### 2. Verify GitHub SLSA build provenance

Every release asset is attested by `actions/attest-build-provenance` during CI builds:

```sh
gh attestation verify XAXA.Terminal_0.9.38_amd64.deb --repo kilicberkay/xaxa-terminal
```

## Portable mode

XAXA Terminal enters **portable mode** automatically when any of the following exists next to the executable:

- A `data/` directory
- A `portable` or `portable.flag` file

In portable mode, `vault.xaxa` and local encrypted databases (`history.xaxa`, `clipboard.xaxa`, `scrollback.xaxa`, `versions/`) are stored inside `<exe_dir>/data/` instead of the OS application config directory, and in-app updates are disabled (`external`).

## In-app updates

Update checks are **opt-in** (**Settings → About & Updates**) and query GitHub Releases (`latest.json`). Downloaded updates are verified against the project's embedded **Minisign** public key before installation.

| Install Type | In-App Auto-Update? | Behavior |
| --- | :---: | --- |
| Windows NSIS installer (`.exe`) | Yes | Passive signed installer update |
| macOS `.dmg` / `.app` | Yes | Signed `.app.tar.gz` update |
| Linux `.AppImage` | Yes | Signed AppImage replacement |
| Linux `.deb` / `.rpm` | No (`package`) | Opens the release download page |
| Arch `PKGBUILD` / Portable zip | No (`external`) | Managed by package manager or manual replace |
