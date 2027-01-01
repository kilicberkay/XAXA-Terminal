# Microsoft Store package (MSIX)

The Store signs the package, so people who install from the Store see no SmartScreen warning. The installer and the portable zip on GitHub are not affected.

`build.ps1` packs a release build. The `Store package (MSIX)` workflow builds it, installs a test-signed copy on a runner, starts the app and keeps the unsigned package as an artifact. The release workflow sends that package to the Store once [automatic submission](#automatic-submission) is set up.

## Differences from the normal installation

- The Store installs updates; the in-app updater is off.
- "Launch on system startup" is not offered: the registry entry it writes has no effect in a package.
- AI agents start `xaxa-mcp` by its alias in `%LOCALAPPDATA%\Microsoft\WindowsApps`.
- **Uninstalling the Store version also deletes the vault and history created in it.** Windows keeps new files under `AppData` in the package's own folder. Export a backup first.
- A vault of an earlier normal installation is a real file in `AppData`, so both versions can open the same one.
- The Store rejects versions that start with 0, so 0.9.41 is packed as 1.9.41.0.

## Submitting

Store ID: [9N2GLV2QWW82](https://apps.microsoft.com/detail/9N2GLV2QWW82). The identity in `build.ps1` is the one from Partner Center → *Product identity*.

1. Run the `Store package (MSIX)` workflow on the release commit and download the `store-msix` artifact. Unzip it: Partner Center wants the `.msix` file.
2. Upload it in a new submission. The Store signs it after certification.

### Automatic submission

With the four secrets below, `release.yml` sends every stable release to the Store after it is published on GitHub. Pre-releases are not sent. Without the secrets these jobs are skipped, and a failed submission does not affect the GitHub release. Price, listing texts and screenshots are taken over from the last submission, including its "What's new" text.

Requirements: the app is already published in the Store, and it is free ([Microsoft's guide](https://learn.microsoft.com/windows/apps/publish/msstore-dev-cli/github-actions)). Microsoft's pages do not say whether an *individual* developer account can connect a Microsoft Entra tenant; the first step shows it.

1. Partner Center → *Account settings → Tenants*: associate a Microsoft Entra tenant, or create one there for free.
2. *Account settings → User management → Microsoft Entra applications*: create an application with the role **Manager (Windows)**. If the tab is missing, sign in with the tenant's administrator account.
3. Open the application, copy the tenant ID and the client ID, and add a key. The key is shown only once and it expires, so note the date.
4. Copy the seller ID from *Account settings → Identifiers* (or *Legal info*).
5. On GitHub, *Settings → Secrets and variables → Actions → New repository secret*:

| Secret | Value |
|---|---|
| `PARTNER_CENTER_TENANT_ID` | Tenant ID |
| `PARTNER_CENTER_SELLER_ID` | Seller ID |
| `PARTNER_CENTER_CLIENT_ID` | Client ID of the application |
| `PARTNER_CENTER_CLIENT_SECRET` | The key |

If *Microsoft Store submission* fails, the release run shows why. It stops when Partner Center still has an open submission, for example the previous version in certification: wait until that is published (or delete it), then use *Re-run failed jobs*.
