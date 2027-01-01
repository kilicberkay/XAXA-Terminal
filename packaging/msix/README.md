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

1. Register at [storedeveloper.microsoft.com](https://storedeveloper.microsoft.com) as an individual. Check that your country is in the list before you go on; it cannot be changed later.
2. Reserve the name "XAXA Terminal" in Partner Center and open *Product identity*.
3. Run the workflow by hand with the three values from that page and download the `store-msix` artifact.
4. Upload it in a new submission. Explain `runFullTrust`: a desktop terminal that starts local shells and reads SSH keys.
