# Windows Code Signing Policy & Setup (SignPath.io)

Free code signing on Windows is provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

> [!NOTE]
> Signing is not active yet: the SignPath Foundation has not approved the project and the variables below are not configured, so current releases (including `v0.9.41`) are unsigned. Every release includes `SHA256SUMS.txt` and a GitHub SLSA build provenance attestation for verification.

## Signing Policy

- **Build & release**: Signed Windows binaries (`XAXA.Terminal_*_x64-setup.exe` and `XAXA.Terminal_*_x64-portable.zip`) are built exclusively by GitHub Actions, on GitHub-hosted runners, from tagged commits on `main` via [`.github/workflows/release.yml`](../.github/workflows/release.yml).
- **Authors, reviewers and approvers**: Berkay KILIÇ (`@kilicberkay`). Every signing request is approved by hand.
- **Privacy**: XAXA Terminal is local-only and collects no telemetry, analytics, or user data (see [SECURITY.md](../SECURITY.md)).

## How a release is signed

SignPath signs GitHub workflow artifacts and cannot sign files inside an NSIS installer, so the Windows build in `release.yml` makes **two signing requests** per release:

1. `xaxa-terminal.exe` and `xaxa-mcp.exe` (artifact configuration `app-binaries`).
2. The installer, rebuilt from those signed files (artifact configuration `installer`).

The workflow then checks every signature and its timestamp on an installed copy, signs the installer again with the Tauri updater key, replaces it on the draft release and packs the portable zip from the signed files. `latest.json`, the Scoop and Winget manifests, `SHA256SUMS.txt` and the provenance attestation are made after that, from the signed files.

Each request waits up to 2 hours for approval. If one is denied, times out or fails a check, the job fails and the release stays a draft; "Re-run failed jobs" builds and asks again.

`conpty.dll` and `OpenConsole.exe` keep Microsoft's signature. The uninstaller that NSIS generates inside the installer is not signed.

## Setup

### 1. Apply

Apply at [signpath.org/apply](https://signpath.org/apply) and read the [terms](https://signpath.org/terms) first. The Foundation also looks at a project's reputation and can ask for independent mentions such as reviews or articles, so a new project may be told to apply again later. Multi-factor authentication is required on both the GitHub and the SignPath account.

### 2. Set up SignPath

- **Project**: repository URL `https://github.com/kilicberkay/XAXA-Terminal`. Add the predefined *GitHub.com* trusted build system to the organization and link it to the project.
- **Artifact configurations**: create two with exactly these slugs and paste the XML from the repository. They restrict the product name and version, as the Foundation requires.
  - `app-binaries`: [`packaging/signpath/app-binaries.xml`](../packaging/signpath/app-binaries.xml)
  - `installer`: [`packaging/signpath/installer.xml`](../packaging/signpath/installer.xml)
- **Signing policies**: `test-signing` and `release-signing`. On `release-signing` turn on trusted build system and origin verification, and require one approval by the maintainer. Releases are built from `v*` tags, not from a branch: look at the origin that SignPath shows for a test request before restricting the allowed branch names.
- **CI user**: create one, make it a submitter on both policies and generate its API token. SignPath shows the token once.
- **GitHub App**: install the SignPath GitHub App on this repository if the Foundation asks for source code policies; it is used to evaluate the audit log.

### 3. Configure GitHub

Add these in GitHub → *Settings → Secrets and variables → Actions*. Add `SIGNPATH_ORG_ID` last: it turns signing on.

| Type | Name | Value |
| --- | --- | --- |
| Secret | `SIGNPATH_API_TOKEN` | API token of the SignPath CI user |
| Variable | `SIGNPATH_PROJECT_SLUG` | SignPath project slug (e.g. `xaxa-terminal`) |
| Variable | `SIGNPATH_SIGNING_POLICY_SLUG` | `test-signing` first, then `release-signing` |
| Variable | `SIGNPATH_ORG_ID` | SignPath organization ID |

Without `SIGNPATH_ORG_ID` releases are built unsigned, as before. With it, a missing value stops the release in the preflight job.

### 4. Test, then switch

1. With `test-signing`, push a pre-release tag such as `v0.9.42-rc.1` (the version files must match it). Both requests must complete. The run then **fails on purpose** at "Verify the signed installer", because a test certificate is not trusted, and nothing is published. Delete the draft release and the tag.
2. Set `SIGNPATH_SIGNING_POLICY_SLUG` to `release-signing` and tag another pre-release. Approve both requests in SignPath, then check the published installer: *Properties → Digital Signatures* must name SignPath Foundation. Pre-releases do not reach the in-app updater, Homebrew, Scoop or Winget.
3. Update the "not OS code-signed yet" notes in this file, `README.md`, `SECURITY.md`, `docs/PLATFORM_TESTING.md` and `docs/guides/INSTALLATION.md`, and add the line "Free code signing provided by SignPath.io, certificate by SignPath Foundation" to the README. The release notes change by themselves.

SmartScreen may still warn for a while after the first signed release, until the certificate and the files have enough reputation.
