# Session & Workspace Management

XAXA Terminal organizes both remote infrastructure connections and local project repositories from a single window, with multi-window detachment when needed.

## Connections, Folders, Identities & Group Defaults

- **Nested folders**: Organize hosts into arbitrary hierarchies (`Production/EU`, `Staging/DB`) with favorites, color tags, sorting by name or recent use, bulk multi-select move/delete, and a 30-day soft-delete trash (up to 50 items) with undo.
- **Reusable Identities**: Store a login once (username, authentication method, key/certificate, optional password) and link it from multiple profiles. Updating the identity updates all linked sessions; unlinking leaves a copy on each session.
- **Group Defaults**: Set default username, identity, jump host, or keep-alive on a folder group so child profiles inherit empty fields automatically.

## Tabs, Split Panes & Detached Windows

- **9 Grid Layouts**: `1×1`, `2×1`, `1×2`, `3×1`, `2×2`, `2×2 main`, `2×3 main`, `3×2`, `3×3`. Panes inside a single tab can freely mix local shells and different SSH hosts.
- **Tab Management**: Pin/unpin tabs (pinned tabs survive *Close others*, *Close to the right*, and *Close all*), color tags, inline rename (`Ctrl+Shift+F2`), drag-reorder, reopen last closed tab (`Ctrl+Shift+Y`), save/restore named workspaces, and drag a tab out to detach it into its own live `tab-N` window without dropping the PTY, SSH, or RDP/VNC stream.
- **Walking Through Tabs**: `Ctrl+Shift+Left` / `Ctrl+Shift+Right` go to the tab on the left or right, also from a terminal. In the key menu, `T` and then the arrows do the same until `Enter` or `Esc`.
- **Session Restore**: Reopens open tabs and (optionally) locally encrypted terminal scrollback on startup. Local panes reopen in their last working directory (including WSL distros).

## Multi-Exec with Production Guardrails

Broadcast keystrokes from one input to all joined panes in a split tab:

- Red-tagged (production) panes display a top accent bar, are **excluded from auto-join** (SSH, Telnet and serial sessions, also when opened from an empty cell or by a split), take part only when joined by hand, and prompt before risky or multi-line pastes.
- Hidden or zoomed-out panes never receive broadcast input.

## Projects View & AI Agent Cockpit

Switch the sidebar to **Projects** to group local terminal panes by git repository root (or plain folder), including WSL repositories:

- **Inline Git Header**: Displays branch, detached SHA, ahead/behind counts, uncommitted diff counts (`+insertions -deletions`), merge/rebase/cherry-pick state, linked worktrees, and local listening TCP port badges (Linux).
- **Interactive Git Dialog** (`Ctrl+Shift+G`): Filter changed files, inspect Unified (Wrap on by default) or Split diffs, stage/unstage, discard with confirmation, commit, fetch/pull/push, create and switch branches, and create/remove/prune linked worktrees. Every action has a key, shown on its button or in its tooltip; the same letters work on a focused project in the sidebar.
- **Pinned Projects & Recipes**: Pin up to 9 repositories to `Alt+1`–`Alt+9`, and save multi-pane **Workspace Recipes** (layout, working directories, shells, and optional per-pane startup commands with explicit confirmation).
- **CLI Coding Agent Tracking (OSC 7501 + OSC 133)**: XAXA Terminal does **not** embed an LLM or cloud AI chat. Instead, it tracks local CLI agents running inside your terminal panes — **Claude Code**, **Codex**, **Antigravity**, **Gemini CLI**, **Aider**, **OpenCode**, **Cursor Agent**, **Amp**, and **Goose** — displaying `waiting` (permission/question/auth), `working`, `done`, `error`, and `idle` states on tabs, sidebar rows, and the status bar.
  - Press `Ctrl+Shift+A` to jump to the next waiting agent (even across detached XAXA windows) and `Ctrl+Shift+Backspace` to jump back.
  - **Agent Change Review**: Snapshots git state when an agent begins working, summarizes the resulting diff when it finishes, and lets you send sanitized line-level feedback directly back into the agent's pane.
  - **Close Protection**: Closing a tab, pane, or window while an agent is active always asks for confirmation.

## Port Forwarding

Open the **Port Forwarding** view to manage tunnels on active SSH connections:

- **Local (`-L`)**: Forward a local port through the SSH host to a remote target.
- **Remote (`-R`)**: Expose a local service on the remote host.
- **Dynamic (`-D`)**: Run a local SOCKS5 or HTTP CONNECT proxy over SSH.
- Displays live RX/TX byte counters, allows restarting stopped tunnels, supports saving tunnels to profiles for auto-start, and warns before binding non-loopback interfaces.

## Productivity Drawers

- **Key Menu** (`Ctrl+Shift+K`): Shows the next key for every action that works right now ([all keys](KEYBOARD_SHORTCUTS.md#key-menu)).
- **Command Palette** (`Ctrl+K` / `Ctrl+Shift+P`): Fuzzy search across open tabs, projects, saved profiles, snippets, actions, and shortcuts — or run quick-connect URIs directly.
- **Snippets**: Vault-encrypted command templates with `{{variable}}` prompts, ranked by profile tags, runnable in one click or broadcast to tagged tabs.
- **Clipboard History** (`Ctrl+Alt+Shift+V`): Device-local encrypted history of copies/pastes inside XAXA with search, pin, and save-as-snippet; filters out passwords, private keys, JWTs, tokens, password prompts, and concealed clipboard markers; auto-clears copied TOTP codes after 30 s.
- **Activity & File Version History**: Searchable encrypted log of connections, edits, settings, and tab events. Remote text edits keep encrypted local versions (30 days / 50 MiB cap) with diff-before-restore.
