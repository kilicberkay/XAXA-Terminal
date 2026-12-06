# Contributing

1. Fork and create a branch from `main`.
2. Install: `npm ci` (Node LTS, stable Rust, and the Tauri 2 platform dependencies listed in the README).
3. Before opening a PR, run:
   ```sh
   npm run check && npm test
   cd src-tauri && cargo clippy --all-targets -- -D warnings && cargo test --lib
   ```
4. Add or update a test for logic changes. New user-visible strings must be added to every locale in `src/locales/`.
5. Do not add telemetry or network calls other than the documented opt-in update check.

Report security issues privately (see [SECURITY.md](SECURITY.md)).
