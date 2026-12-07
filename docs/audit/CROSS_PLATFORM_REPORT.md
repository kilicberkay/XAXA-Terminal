# Platform verification

| Platform | Static review | Local build and runtime | Packaging and CI |
| --- | --- | --- | --- |
| CachyOS Linux x86_64, Xvfb/X11 | Linux cfg, GTK tray, WebKitGTK and local PTY | Linux 7.3.7, WebKitGTK 2.54.4. Rust gates and the real Tauri Selenium suite were run. | Optimized release binary and amd64 DEB were built. Installer installation is still open. |
| Arch Linux | PKGBUILD, build script and desktop entry were reviewed | No separate distribution other than CachyOS was run | ShellCheck and PKGBUILD/.SRCINFO consistency with a synthetic DEB passed. Not equivalent to installing a real DEB. |
| Ubuntu/Debian and Fedora | Tauri dependencies, DEB and RPM configuration | No local distribution or container package test was done | Ubuntu CI job and DEB/RPM targets are defined. There is no remote CI result on this branch. |
| Linux Wayland, KDE, GNOME | Tray registration and window visibility paths were reviewed in source | Tests on a local Wayland compositor, a real Secret Service and panel restart are still open | AppImage installation test is still open |
| Windows x86_64 | WebView2, ConPTY, SSH agent, paths and NSIS conditions were reviewed in source | No local Windows build or runtime | Rust CI and an NSIS install verification step are defined. No execution evidence on this branch. |
| macOS Intel and Apple Silicon | Dock reopen, Keychain, macOS conditions and DMG configuration were reviewed in source | No local macOS build or runtime | A release job is defined for both architectures. The Rust e2e GTK/Tauri loop is disabled on macOS. |

Selenium could not find the debug binary it expects on the first call. With the release binary given explicitly and D-Bus isolation, the initial seven Linux desktop tests passed. In earlier patched runs a WebDriver timeout was observed during profile CRUD. With the new session ports, seven scenarios including profile CRUD passed twice on the current binary. This result alone does not establish the exact cause of the old timeout.

The Docker socket was not accessible to the user. Five Rust protocol tests passed against a loopback OpenSSH set up with a separate file system and a synthetic user. A full Selenium run with the current release binary passed seven desktop tests, five real OpenSSH/SFTP tests and one WebDriver startup test.

The DEB contents include the executable, Tauri's visible launcher and the project's second desktop entry. The package version is `0.9.0`, architecture `amd64`. For the local trial package, update signature generation was disabled through CLI configuration.

The new session recording file-open routine passed an isolated Rust metadata build for the `x86_64-pc-windows-msvc` and `x86_64-apple-darwin` targets. A full offline `cargo check` did not start because `bitflags 1.3.2` was missing from the cache on Windows and `base64 0.21.7` on macOS. File sharing behavior on both targets is still open in a local runtime.

Findings XPL-01 and XPL-02 on the Linux tray lifecycle are in the [bug hunt report](BUG_HUNT_REPORT.md). Verifying the hide and restore window behavior with a real panel server is pending.
