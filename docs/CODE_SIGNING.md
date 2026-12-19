# Windows Code Signing Policy & Setup (SignPath.io)

Free code signing on Windows is provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

> [!NOTE]
> Signing is not active yet: the SignPath variables below are not configured, so current releases (including `v0.9.34`) are unsigned. Every release includes `SHA256SUMS.txt` and a GitHub SLSA build provenance attestation for verification.

## Signing Policy

- **Build & release**: Signed Windows binaries (`XAXA.Terminal_*_x64-setup.exe` and `XAXA.Terminal_*_x64-portable.zip`) are built exclusively by GitHub Actions from tagged commits on `main` via [`.github/workflows/release.yml`](../.github/workflows/release.yml).
- **Approvers / maintainers**: Berkay KILIÇ (`@kilicberkay`).
- **Privacy**: XAXA Terminal is local-only and collects no telemetry, analytics, or user data (see [SECURITY.md](../SECURITY.md)).

## Enabling Signing in GitHub Actions

Once your SignPath.io Open Source project is approved, add the following repository **Variables** and **Secret** in GitHub → *Settings → Secrets and variables → Actions*:

| Type | Name | Value |
| --- | --- | --- |
| Variable | `SIGNPATH_ORG_ID` | Your SignPath Organization ID |
| Variable | `SIGNPATH_PROJECT_SLUG` | Your SignPath Project slug (e.g. `xaxa-terminal`) |
| Variable | `SIGNPATH_SIGNING_POLICY_SLUG` | Your Signing Policy slug (e.g. `release-signing`) |
| Secret | `SIGNPATH_API_TOKEN` | SignPath CI user API token |

Until `SIGNPATH_ORG_ID` and `SIGNPATH_API_TOKEN` are set, the signing step in `release.yml` is skipped automatically and unsigned builds continue to work as before.

## What is missing before the signing step can be enabled

Setting the variables and the secret is not enough: the `Sign Windows artifacts (SignPath.io)` step in `release.yml` is a placeholder and would fail or have no effect today.

- `github-artifact-id` is empty. SignPath signs a GitHub artifact, so the files to sign (the NSIS installer and the portable `xaxa-terminal.exe`) must first be uploaded with `actions/upload-artifact`, and the step needs that artifact's ID.
- The signed files in `output-artifact-directory` are never used. Nothing uploads them to the release, so the unsigned installer and zip would still be published.
- The order is wrong. The portable zip is uploaded before the signing step, and the installer is uploaded by `tauri-action` before it.
- Everything computed from the unsigned installer would go stale after signing: the updater `.sig` (made with the Tauri updater key over the installer bytes), `latest.json`, the Scoop/Winget/Homebrew hashes and `SHA256SUMS.txt`. The installer must be signed first, then re-signed with the updater key, and the manifests rendered from the signed file.
