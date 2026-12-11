# Windows Code Signing Policy & Setup (SignPath.io)

Free code signing on Windows is provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

> [!NOTE]
> Signing is not active yet: the SignPath variables below are not configured, so releases up to and including 0.9.14 are unsigned.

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
