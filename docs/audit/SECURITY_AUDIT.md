# XAXA Terminal security audit

The review was done in the local working copy. Protocol and vault tests used keys generated in temporary directories and synthetic records.

| Area | Implementation reviewed | Evidence and limits |
| --- | --- | --- |
| Vault cryptography | [vault.rs](../../src-tauri/src/vault.rs) · Argon2id, XChaCha20-Poly1305, random salt and nonce, authenticated header | Rust tests cover KDF limits, format, bit flips, truncation and wrong password behavior. No external cryptographic certification was done. |
| Data integrity | Vault backup, password change, synced vault, encrypted export/import | Rust tests include a corrupt primary vault, backup protection and parallel updates. Process kill and physical disk-full simulation are still open. |
| Vault lock | IPC lock list, manual lock, remembered key | Under SEC-01, the final policy check and vault unlock are under the same mutex. A synthetic key test verifies the password policy after lock. Rust and security specialists did a source check. A concurrency test with a real keyring is still open. |
| Authentication | [ssh.rs](../../src-tauri/src/ssh.rs) · key trust, change, cancel and agent | In-process tests cover unknown/changed key, password, key, 2FA, ProxyJump and agent. End-to-end verification of certificates and agent forwarding is still open. |
| Permission boundary | [Tauri capabilities](../../src-tauri/capabilities/default.json), CSP, locked IPC list | Permissions are limited to the main window. Rust tests exist for IPC and external URL behavior. |
| Local privacy | [secrets.rs](../../src-tauri/src/secrets.rs), [vault.rs](../../src-tauri/src/vault.rs), [app.svelte.ts](../../src/lib/app.svelte.ts) | Scope covers build, tests and source review. Not all OS keyrings and long-session memory remnants were measured. |
| Packaging and updates | [Tauri configuration](../../src-tauri/tauri.conf.json) and [release workflow](../../.github/workflows/release.yml) | The signed update configuration was reviewed. No signed update or installer installation was run. The scope of OS package signing is in the [project security policy](../../SECURITY.md). |
| Dependencies | npm production and development dependencies | Two npm audit runs returned 0 advisories. `cargo-audit` and `cargo-deny` were not installed for a local Rust advisory scan. The CI configuration has a cargo-deny job. |

For SEC-02, the memory limit on main vault and backup reads is still open. In SFTP resume, metadata only selects candidates. The full target goes through content and EOF comparison, and the stored part resumes from the verified prefix. If another process changes the content of the same open file during a transfer, there is no snapshot guarantee. The remaining finding about the SFTP text editor that writes directly is in the [bug hunt report](BUG_HUNT_REPORT.md).

In the automatic flow of the external editor, the transfer fails if there is no permission to create a temporary file. Servers where the file is writable but the folder is not also hit this case. An independent review confirmed that a size overflow returns without modifying the target. In the old SFTP rename path, if both the move and the rollback fail, the original content may remain under the backup name.

For session recording, a second write session is blocked before the file is truncated. The Unix file lock also blocked opening the same file a second time through a hard link. File systems that do not support file locking may refuse to open a recording. The Windows sharing mode was reviewed through source and a metadata build. On remote tunnel stop, the app cuts the local relay. If the server does not acknowledge, it keeps the port reservation for a retry.
