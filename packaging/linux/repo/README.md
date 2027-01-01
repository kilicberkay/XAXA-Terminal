# apt and rpm repositories

Signed package repositories for Debian/Ubuntu (apt), Fedora (dnf) and openSUSE (zypper), hosted on GitHub Pages at `https://kilicberkay.github.io/XAXA-Terminal/`. That page shows the commands for users.

The [`Linux repositories`](../../../.github/workflows/linux-repo.yml) workflow takes the `.deb` and `.rpm` of the three latest stable releases, checks their build provenance, signs, installs the package from the result in clean distribution containers and then publishes. `release.yml` starts it after every stable release. Without the secret below nothing is published, and a failure here does not affect the GitHub release. On pull requests it runs with a throwaway key.

- `build.sh` builds the site, `verify.sh` does the test installations.
- The `.rpm` in the repository carries a GPG signature, so its checksum differs from the release asset. The `.deb` is identical.
- With the repository set up, the app leaves updates to the package manager (`LINUX_REPO_FILES` in `src-tauri/src/lib.rs`). The repository files must therefore keep their names.
- GitHub Pages has a soft limit of 100 GB of traffic a month, which is roughly 9,000 package downloads.

## Setup

1. GitHub → *Settings → Pages → Build and deployment → Source*: **GitHub Actions**.
2. Create the key on your own computer. It has no expiry date, because users would have to add the repository again:

   ```sh
   export GNUPGHOME="$(mktemp -d)"
   gpg --batch --pinentry-mode loopback --passphrase '' --quick-gen-key 'XAXA Terminal repository' rsa4096 sign never
   gpg --armor --export-secret-keys > ~/xaxa-repo-key.asc
   ```

3. Put the whole content of `~/xaxa-repo-key.asc` in GitHub → *Settings → Secrets and variables → Actions → New repository secret*, named `LINUX_REPO_GPG_KEY`.
4. Keep the file in a safe place, such as a password manager, and delete it from the disk. Whoever has it can sign packages that users' computers accept. If it is lost, every user has to add the repository again.
5. *Actions → Linux repositories → Run workflow* on `main` publishes the current release. Later releases follow by themselves.
