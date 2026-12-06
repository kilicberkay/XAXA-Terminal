# Security Policy

## Supported Versions

Only the latest minor release receives security fixes.

| Version | Supported |
| ------- | --------- |
| 0.7.x   | Yes       |
| < 0.7   | No        |

## Code Signing

Release packages are not OS code-signed (no Windows Authenticode, no Apple Developer ID / notarization). Verify downloads with `SHA256SUMS.txt` and the GitHub build provenance attestation. In-app updates are verified against the embedded minisign public key.

## Reporting a Vulnerability

If you discover a security vulnerability in XAXA Terminal (such as vault cryptography, host key verification, SFTP path handling, or terminal injection issues), please **do not** open a public GitHub issue.

Instead, report it privately using **GitHub Security Advisories** (`Security` → `Report a vulnerability` at `https://github.com/kilicberkay/xaxa-terminal/security/advisories/new`) or contact the maintainer directly via GitHub (`@kilicberkay`).

Please include:
- A clear description of the vulnerability and its potential impact
- Steps to reproduce or a minimal proof of concept
- Affected version and operating system

## Response Timeline

- **Acknowledgment:** Within 72 hours of receiving your report.
- **Triage & fix plan:** Within 7 days for confirmed vulnerabilities.
- **Disclosure:** Coordinated with the reporter once a patched release is available.
