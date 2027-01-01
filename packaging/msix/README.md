# Microsoft Store package (MSIX)

The Store signs the package, so people who install from the Store see no SmartScreen warning. The installer and the portable zip on GitHub are not affected.

`build.ps1` packs a release build. The `Store package (MSIX)` workflow builds it, installs a test-signed copy on a runner, starts the app and keeps the unsigned package as an artifact. Nothing is published automatically.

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
