# Installation

Pre-built packages for every release are published on [GitHub Releases](https://github.com/kilicberkay/xaxa-terminal/releases/latest); the v0.9.41 assets are listed on the [v0.9.41 release page](https://github.com/kilicberkay/XAXA-Terminal/releases/tag/v0.9.41) alongside `SHA256SUMS.txt`.

## Pre-built packages (v0.9.41)

| Platform | Artifact | Size | Install Method |
| --- | --- | ---: | --- |
| **Windows (x64)** | `XAXA.Terminal_0.9.41_x64-setup.exe` | 7.18 MiB (7,526,748 B) | Run installer (per-user, no admin required; bundles ConPTY) |
| **Windows Portable (x64)** | `XAXA.Terminal_0.9.41_x64-portable.zip` | 9.44 MiB (9,899,916 B) | Extract anywhere (incl. USB) and run `xaxa-terminal.exe` |
| **macOS Apple Silicon** | `XAXA.Terminal_0.9.41_aarch64.dmg` | 9.48 MiB (9,937,664 B) | Open `.dmg` and drag **XAXA Terminal** to **Applications** |
| **macOS Intel** | `XAXA.Terminal_0.9.41_x64.dmg` | 10.16 MiB (10,650,854 B) | Open `.dmg` and drag **XAXA Terminal** to **Applications** |
| **macOS (Homebrew)** | `kilicberkay/tap/xaxa-terminal` | — | `brew install --cask kilicberkay/tap/xaxa-terminal` |
| **Debian / Ubuntu (x64)** | `XAXA.Terminal_0.9.41_amd64.deb` | 10.79 MiB (11,315,774 B) | `sudo apt install ./XAXA.Terminal_0.9.41_amd64.deb` |
| **Fedora / openSUSE (x64)** | `XAXA.Terminal-0.9.41-1.x86_64.rpm` | 10.80 MiB (11,322,717 B) | `sudo dnf install ./XAXA.Terminal-0.9.41-1.x86_64.rpm` |
| **Any Linux (x86_64)** | `XAXA.Terminal_0.9.41_amd64.AppImage` | 84.74 MiB (88,861,176 B) | `chmod +x XAXA.Terminal_*.AppImage && ./XAXA.Terminal_*.AppImage` |
| **Arch Linux** | `PKGBUILD` + `SRCINFO` (attached to release) | — | Download `PKGBUILD` into an empty directory and run `makepkg -si` |

### Linux package repositories (apt, dnf, zypper)

Add the repository once and new stable versions arrive with your system updates. If you already installed the `.deb` or `.rpm` by hand, the same commands move it to the repository. x86_64 only.

```sh
# Debian 12+ / Ubuntu 22.04+
sudo wget -O /etc/apt/sources.list.d/xaxa-terminal.sources https://kilicberkay.github.io/XAXA-Terminal/xaxa-terminal.sources
sudo apt update && sudo apt install xaxa-terminal

# Fedora
sudo curl -fLo /etc/yum.repos.d/xaxa-terminal.repo https://kilicberkay.github.io/XAXA-Terminal/xaxa-terminal.repo
sudo dnf install xaxa-terminal

# openSUSE
sudo zypper addrepo https://kilicberkay.github.io/XAXA-Terminal/xaxa-terminal.repo
sudo zypper install xaxa-terminal
```

dnf and zypper ask you to trust the signing key the first time. Its fingerprint is `0447 EC57 DE29 7AC2 10F3 3BB6 1930 0412 ADCB 04BB`.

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
Get-FileHash .\XAXA.Terminal_0.9.41_x64-setup.exe -Algorithm SHA256
```

### 2. Verify GitHub SLSA build provenance

Every release asset is attested by `actions/attest-build-provenance` during CI builds:

```sh
gh attestation verify XAXA.Terminal_0.9.41_amd64.deb --repo kilicberkay/xaxa-terminal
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
| Linux `.deb` / `.rpm`, installed by hand | No (`package`) | Opens the release download page |
| Linux `.deb` / `.rpm` with the [repository](#linux-package-repositories-apt-dnf-zypper) | No (`external`) | Updated by apt, dnf or zypper; up to v0.9.41 the app still points at the release page |
| Arch `PKGBUILD` / Portable zip | No (`external`) | Managed by package manager or manual replace |
