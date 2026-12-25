# Security Model

XAXA Terminal is engineered as a **strictly local-first** application: no user accounts, no cloud backend, no analytics, and no telemetry. Every claim below is verified directly against `src-tauri/src/`.

For vulnerability reporting and release verification procedures, see [SECURITY.md](../../SECURITY.md).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../diagrams/security-architecture-dark.svg">
  <img alt="XAXA Terminal local-first security and vault architecture flow" src="../diagrams/security-architecture-light.svg" width="100%">
</picture>

## 1. Encrypted Vault Format (`src-tauri/src/vault.rs`)

Profiles, credentials, identities, snippets, group defaults, `known_hosts`, and pinned TLS certificates are stored in a single encrypted file (`vault.xaxa`):

- **Binary layout**: `magic(8) | version(1) | argon2_m(4) | argon2_t(4) | argon2_p(4) | salt(16) | nonce(24) | XChaCha20-Poly1305(JSON)`
- **Header authentication**: All 61 header bytes are authenticated as AEAD Associated Data (AAD).
- **Key derivation**: Argon2id v0x13 (`m = 65536 KiB` / 64 MiB, `t = 3`, `p = 1`, 16-byte random salt) producing a 32-byte key. On load, parameters are strictly bounded (`m <= 1 GiB`, `m * t <= 2 GiB·passes`; stricter on untrusted imports: `m <= 256 MiB`).
- **Encryption**: XChaCha20-Poly1305 with a fresh random 24-byte nonce on every write.
- **Password rules**: Master password requires at least 10 characters (`MIN_PASSWORD_CHARS = 10`) with exponential unlock failure backoff (`250 ms` to `5000 ms`).
- **Atomic writes & recovery**: Unix directories are created `0700`, temp files `0600`, flushed with `fsync`, atomically renamed, and parent directory `fsync`'d. A `.bak` backup is only updated when the previous file decrypted cleanly. After a failed unlock the user can open that backup with the password it was made with; attempts share the backoff above, and the vault file that did not open is kept.

### Device-local encrypted databases

Using the same vault key and AEAD container format, four additional files stay strictly **device-local** (never included in BYO-Sync or encrypted vault exports):

- `history.xaxa` (`XAXAHST\0`) — Activity log
- `clipboard.xaxa` (`XAXACLP\0`) — Clipboard history
- `scrollback.xaxa` (`XAXASCR\0`) — Optional restored terminal scrollback
- `versions/` (`index.xaxa` + `<id>.xaxa`, 50 MiB total cap, 30-day retention) — Remote file edit snapshots

## 2. Memory Hygiene & Secret Isolation (`zeroize`, `secrets.rs`)

- Derived vault keys, `Secret`, `Snippet`, `Payload` (`known_hosts`), file versions, and connect request secrets wrap sensitive bytes in `Zeroizing` / `Drop::zeroize` so plaintext is wiped on drop and lock.
- Vault serialization uses an exact-size `Counter` pre-pass before allocating the buffer so growing `Vec` reallocations do not leave plaintext copies in freed heap chunks.
- `src-tauri/src/secrets.rs` ensures profile passwords, TOTP secrets, proxy credentials, and vault-embedded SSH private keys (up to 64 KiB) are **never** returned to the WebView frontend.
- Failed SSH key generation (`keygen.rs`) removes partial files on write errors and deletes the private key if writing the public key fails.

## 3. IPC Lock Gate & Auto-Lock (`lib.rs`)

- Every one of the **308 `#[tauri::command]` handlers** is wrapped by `guard_locked`.
- When `!vault::is_unlocked()`, any command outside the 49-command `ALLOWED_WHILE_LOCKED` allowlist (vault unlock/create/status/reset, window/tray controls, session cancel/disconnect teardown, and finishing a recording that the lock ended) is rejected with `err.vault.locked`.
- **Auto-lock** defaults to 15 minutes of inactivity, syncs activity timestamps across detached windows, and locks immediately upon detecting an OS sleep/suspend gap (`> 3 min`).

## 4. Optional OS Keyring ("Remember on this device")

- Disabled by default.
- When enabled, stores the **derived 32-byte vault key** (never the master password) via `keyring 3.6` (macOS Keychain, Windows Credential Manager, Linux Secret Service) under service `xaxa-terminal`, account `vault-key`.
- Rotated automatically on master password change and removed on vault reset or stale key detection.
- **Trade-off**: Anyone logged in to your OS user session can open the vault without typing the master password.

## 5. Host Keys & TLS Certificate Pinning

- **SSH (`known_hosts.rs`, `ssh.rs`)**: Validates against both the encrypted vault `known_hosts` and read-only `~/.ssh/known_hosts` (including hashed `|1|...` HMAC-SHA1 entries, `@cert-authority`, `@revoked`, and comma-separated host lists with glob `*`/`?` patterns and `!` negation). Unknown or changed keys require explicit user confirmation (one-time in-memory trust or persistent save).
- **FTPS / FTPES / VNC (VeNCrypt) / RDP (`tls.rs`)**: Uses `rustls` with `rustls-native-certs`. Self-signed, expired, or hostname-mismatched certificates present their SHA-256 DER fingerprint for explicit pinning in the vault. Once TLS is required or pinned, XAXA never silently downgrades to plaintext. Plain unencrypted RDP security is never offered.

## 6. Untrusted Input, Import & Hostile Repository Hardening

- **Exported Vault Imports (`sanitize_untrusted = true`)**: Strips fields capable of automatic execution or local resource exposure — `startup_command`, `expect_rules`, `rdp_start_program`, `proxy_command`, `tunnels`, `forward_agent`, `forward_x11_trusted`, `rdp_shared_folder`, `rdp_microphone`, `rdp_smartcards`, and `rdp_printers` — and prevents group default inheritance. Imported `known_hosts` marker lines (`@cert-authority`/`@revoked`) and wildcard or negated host patterns are rejected, and imported lines that conflict with `~/.ssh/known_hosts` are refused.
- **Settings JSON Imports (`guardImport`)**: Cannot modify execution paths, external editors, network/update URLs, or clipboard permissions, and refuses to weaken security locks without explicit user action.
- **Git Workspace Hardening (`git.rs`)**: App-run git commands disable repository/worktree config hooks (`hook.<name>.event`/`command`), disable `core.fsmonitor` and automatic maintenance, set `GIT_ALLOW_PROTOCOL=none` for local/read-only commands (and `https:http:ssh:git:file` for explicit fetch/pull/push to block `ext::` helpers) plus `GIT_NO_LAZY_FETCH=1` and `fetch.all=false` (so fetch never selects remotes the transport guard was not chosen for), validate snapshot paths, and refuse repositories configuring `core.worktree`, `gc.recentObjectsHook`, `git-lfs` commands, or executable hooks (`core.sshCommand`, credential helpers, signing programs) for Commit/Fetch/Pull/Push. Local fetch/pull neutralizes `uploadpack.packObjectsHook` so repo-configured commands cannot run, a pull never runs a merge driver set up by the repository, and UNC paths or host-bearing `file://` remotes are refused on every platform (not only Windows) to prevent SMB/NTLM credential leaks.
- **WebView & OS Boundaries**: Strict CSP in `tauri.conf.json`, minimal per-window Tauri capabilities (`default.json`, `tab-window.json`, `rdp-monitor.json`), `open_external_url` restricted to `http://`/`https://`, loopback-only token-authenticated WebSocket (`ws://127.0.0.1:<port>/?token=<uuid>`) for VNC/RDP frame streaming, and Windows UNC path blocking (`\\host\share`) across vault, secrets, git, and RDP to prevent NTLM credential leaks. S3 disables HTTP redirects and rejects `.`/`..` object segments; WebDAV refuses redirects on mutating requests and only follows same-origin redirects for safe `GET`/`HEAD`/`PROPFIND` requests.

## 7. AI Bridge (`agent_broker/`, `xaxa-mcp`)

- **Off by default**, runs only while enabled and the vault is unlocked. It listens on a socket in a private folder of the user (`0600` in `0700`, peer UID checked) or an owner-only named pipe, and requires a new random token at every start. Any program running as the same user can read that token.
- **Secrets stay in the app**: agents get command output and file contents, never the vault's credentials. Known secrets are also removed from output, as a best effort: an agent that can read a server can read what is stored there.
- **Access per session**: Off, Read-only, Ask, or Session. Read-only runs a fixed list of diagnostic commands with known options and asks for everything else. The list assumes a POSIX shell and the server's own programs: do not use Read-only for a server whose login shell is `cmd.exe` or PowerShell, choose Ask there. `git status` and `git diff` follow the configuration of the repository they run in.
- **Risky commands always ask**, also in an open session. This is a list of patterns, not a sandbox: a program or script on the server can do anything its user can. Use a limited server account where that matters.
- **An approval of a read** covers only reads for its 15 minutes. The client name in the question is what the agent calls itself.
- **Stop** ends running calls, tunnels and approvals and turns the bridge off. A command that already started on a server may still finish there.

## 8. Signed Updates & Build Provenance

- Opt-in update checks (`Settings → About & Updates`) fetch `latest.json` from GitHub Releases and verify signatures against the embedded **Minisign** public key before applying.
- Every release publishes `SHA256SUMS.txt` and GitHub SLSA build provenance attestations (`actions/attest-build-provenance`).
