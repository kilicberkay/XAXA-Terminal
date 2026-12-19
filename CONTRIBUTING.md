# Contributing to XAXA Terminal

Thanks for helping. Bug reports, translations, documentation and code are all welcome. By taking part you agree to the [Code of Conduct](CODE_OF_CONDUCT.md).

> [!IMPORTANT]
> Never report a vulnerability in a public issue. Follow [SECURITY.md](SECURITY.md) instead.

## Ground rules

- **Local-only stays local-only.** No telemetry, analytics or network calls other than the documented opt-in update check.
- **Fake data only.** Tests, fixtures, screenshots and examples use documentation addresses from RFC 5737 (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`), `example.com` hosts and generic users such as `deploy` or `admin`. Never commit real hosts, keys, vaults, paths or names.
- **English** for code comments, docs, commit messages and test names.
- **Small, focused pull requests.** Open an issue first for larger features so the design can be agreed on before you spend time on it.

## Development setup

You need [Node.js](https://nodejs.org/) LTS, [Rust](https://rustup.rs/) (stable) and the Tauri 2 system dependencies listed under [Build from source](README.md#build-from-source).

```sh
git clone https://github.com/kilicberkay/XAXA-Terminal.git
cd XAXA-Terminal
npm ci
npm run tauri dev     # app with hot reload
```

Project layout:

| Path | Contents |
| --- | --- |
| `src/` | Svelte 5 + TypeScript frontend (`components/`, `lib/`, `locales/`) |
| `src-tauri/` | Rust backend: SSH, SFTP, FTP, S3, WebDAV, VNC, RDP, PTY, vault, importers |
| `src-tauri/tests/` | Rust end-to-end tests against in-process servers and the Docker protocol lab (OpenSSH, FTP/FTPS, Telnet, serial, RDP, VNC, MinIO S3, WebDAV, FTPS data certificates); lab fixtures in `tests/docker/` |
| `e2e-ui/` | WebDriver UI tests (`tauri-driver`), including per-protocol flows and the Windows runner suite |
| `packaging/` | Arch Linux `PKGBUILD`, Homebrew cask, Scoop and Winget manifests, Linux/macOS/Windows smoke scripts and Windows runner helpers |
| `docs/` | Brand assets, screenshots, platform testing guide (`PLATFORM_TESTING.md`) and background reports (`docs/audit/`) |

## Checks

CI runs these on every pull request; run them locally before you push:

```sh
npm run check         # Svelte and TypeScript diagnostics
npm test              # Vitest unit and component tests (includes locale key parity)
npm run build         # production frontend build

cd src-tauri
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test --lib
```

The Rust end-to-end suite needs Docker for the protocol lab (OpenSSH, FTP/FTPS, Telnet, S3, WebDAV, VNC and RDP); see [docs/PLATFORM_TESTING.md](docs/PLATFORM_TESTING.md) for `src-tauri/tests/docker/lab.sh` and for the optional `cargo test --lib e2e -- --ignored --skip e2e::bench --test-threads=1` command. The UI e2e suite (`e2e-ui/`) uses `tauri-driver` and the same lab variables.

## Making changes

- **Tests:** add or update a test for every logic change. Bug fixes should come with a test that fails without the fix.
- **Translations:** every user-visible string goes into all ten locales in `src/locales/<lang>/<section>.json` with the `<section>.*` key prefix. `npm test` fails when a key is missing in any locale.
- **Changelog:** describe user-visible changes in one line under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md).
- **UI changes:** include a before / after screenshot in the pull request, taken with fake data.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/) with an optional scope, as in the existing history:

```text
fix(import): map FileZilla "FTP if available" to plain FTP
feat(brand): use the full product name in tray strings
docs: refresh README
```

Common types: `feat`, `fix`, `perf`, `refactor`, `style`, `test`, `docs`, `chore`. Keep the subject under about 72 characters and explain the *why* in the body when it is not obvious.

## Pull requests

1. Fork the repository and create a branch from `main`.
2. Make your change with tests, translations and a changelog line where they apply.
3. Run the checks above.
4. Open a pull request and fill in the template.
