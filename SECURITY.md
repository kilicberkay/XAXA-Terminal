# Security Policy

XAXA Terminal stores SSH credentials and infrastructure metadata, so security reports get priority. The security model is documented in [docs/guides/SECURITY_MODEL.md](docs/guides/SECURITY_MODEL.md) and summarized in the [README](README.md#security--privacy).

## Supported versions

Only the latest minor release line receives security fixes. Please reproduce issues on the [latest release](https://github.com/kilicberkay/xaxa-terminal/releases/latest) before reporting.

| Version | Supported |
| ------- | --------- |
| 0.9.x   | Yes       |
| < 0.9   | No        |

## Reporting a vulnerability

**Do not open a public issue, pull request or discussion for a vulnerability.**

Report it privately through GitHub: [**Report a vulnerability**](https://github.com/kilicberkay/xaxa-terminal/security/advisories/new) (repository **Security** tab → **Report a vulnerability**). If that form is not available, open an issue that only asks for a private contact channel, without any technical details.

Examples of what we want to hear about:

- Vault cryptography, key handling or anything that exposes secrets in memory, on disk or in logs
- Host key or TLS certificate verification bypasses (`known_hosts`, ProxyJump hops, SSH certificates, FTPS and RDP certificate pinning)
- Path traversal or unsafe file handling in SFTP, FTP, S3, WebDAV, archives, pasted image uploads or the external editor round-trip
- Terminal escape-sequence injection (OSC 52, OSC 7, links) or IPC commands reachable from untrusted input
- Update signature verification issues

Please include:

- A description of the issue and its impact
- Steps to reproduce or a minimal proof of concept (use fake hosts and credentials)
- The XAXA Terminal version, operating system and installation type

## What to expect

- **Acknowledgment** within 72 hours.
- **Triage and fix plan** within 7 days for confirmed vulnerabilities.
- **Coordinated disclosure** with the reporter once a fixed release is available.

## Verifying releases

Release packages are not OS code-signed yet (no Windows Authenticode, no Apple Developer ID or notarization). You can verify downloads with:

- `SHA256SUMS.txt`, attached to every release
- the GitHub build provenance attestation: `gh attestation verify <file> --repo kilicberkay/xaxa-terminal`

In-app updates are verified against the minisign public key embedded in the app before installation.
