# Keyboard Shortcuts

33 application shortcuts can be rebound in **Settings → Shortcuts** (with live key recording, conflict detection, and one-click replace). Three of them have no default key: **Start / stop recording**, **Toggle multi-exec** and **Show projects**. Shortcut handling ignores keystrokes during IME composition.

## Key Menu

`Ctrl+Shift+K` (`⌘⇧K`) opens a small menu at the bottom of the window: the next one or two keys run an action, wherever the focus is, also in the terminal. Someone who knows the keys can type them at once. Letters go by what the key types, so they are right on AZERTY and Turkish layouts too.

| Then | Group |
| --- | --- |
| `G` | Git, for the project of the focused pane: `G` changes, `P` pull, `Shift+P` push, `F` fetch, `C` commit, `A` stage all, `B` switch branch (opens the list as a menu), `N` new branch, `W` new worktree, `R` refresh |
| `T` | Tabs: `N` new, `X` close, `R` rename, `U` reopen, `D` duplicate, `P` pin, `A` all tabs, `O` menu of the active tab, `F` search, `M` multi-exec, `L` record |
| `W` | Panes: `R` split right, `B` split below, `X` close, `Z` zoom, `E` equal sizes |
| `F` | Files, in a tab with the file manager: `T` file list / other side, `C` copy and `M` move to the other side, `N` new folder, `R` rename, `H` hidden files, `S` compare folders, `F` filter |
| `S` | Sessions: `N` new, `F` search, `Q` quick connect, `C` reconnect, `E` edit |
| `Q` | Transfers: `Q` show, `P` pause / resume all, `X` cancel all (asks), `C` clear finished |
| `V` | Side panels: `S` sidebar, `F` file panel, `H` command history, `C` clipboard history, `N` snippets, `T` tunnels, `X` close |
| `D` | Remote desktop: `F` full screen, `S` screenshot, `V` view only, `C` send Ctrl+Alt+Del, `X` disconnect |
| `P` `A` `L` `H` `,` `Space` | Projects, next waiting agent, lock, shortcut list, settings, command palette |
| `Z` | The action of the last message, such as Undo |
| `1` – `9`, arrows | Go to a tab, move the focus between panes |

- After `T` the menu stays open for `←` / `→` (walk through the tabs) and `Shift+←` / `Shift+→` (move the tab); after `W` for the arrows (walk through the panes) and `Shift+Arrow` (resize). `Enter` or `Esc` ends it.
- A focused remote screen keeps every key: release it with `Ctrl+Alt+Home` first. A view-only screen lets the app's shortcuts through.
- `Backspace` goes back a level, `Esc` closes. An unknown key does nothing and never reaches the terminal.
- What cannot run right now is not listed. The cheat sheet (`Ctrl+Shift+H`) lists every sequence.

## Navigation, Tabs & Panes

| Linux / Windows | macOS | Action |
| --- | --- | --- |
| `Ctrl+K` (outside terminal) / `Ctrl+Shift+P` | `⌘K` (works inside terminal) / `⌘⇧P` | Open Command Palette |
| `Ctrl+Shift+H` | `⌘⇧H` | Open Keyboard Shortcuts cheat sheet |
| `Ctrl+Shift+T` | `⌘⇧T` | New local terminal tab |
| `Ctrl+Shift+W` | `⌘⇧W` | Close active tab |
| `Ctrl+Shift+X` | `⌘⇧X` | Close focused pane |
| `Ctrl+Shift+Y` | `⌘⇧Y` | Reopen last closed tab |
| `Ctrl+Shift+F2` | `⌘⇧F2` | Rename active tab |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | `⌃Tab` / `⌃⇧Tab` | Next / previous tab |
| `Ctrl+Shift+Left` / `Ctrl+Shift+Right` | `⌘⇧Left` / `⌘⇧Right` | Tab on the left / right (text fields and remote screens keep these keys) |
| `Home` / `End` (on tab bar) | `Home` / `End` | Jump to first / last tab |
| `Ctrl+Shift+PageUp` / `Ctrl+Shift+PageDown` | `⌘⇧PageUp` / `⌘⇧PageDown` | Move tab left / right |
| `Ctrl+1` – `Ctrl+9` | `⌘1` – `⌘9` (works inside terminal) | Go to tab 1–9 (outside terminal on Lin/Win) |
| `Ctrl+Alt+1` – `Ctrl+Alt+9` | `⌃⌥1`–`9` or `⌘⌥1`–`9` | Go to tab 1–9 (works inside terminal) |
| `Ctrl+Shift+D` / `Ctrl+Shift+O` | `⌘⇧D` / `⌘⇧O` | Split focused pane right / down |
| `Ctrl+Shift+Z` | `⌘⇧Z` | Zoom / restore focused pane |
| `Ctrl+Alt+Arrow` | `⌃⌥Arrow` or `⌘⌥Arrow` | Move focus between split panes |

## Terminal & Clipboard

| Linux / Windows | macOS | Action |
| --- | --- | --- |
| `Ctrl+Shift+C` / `Ctrl+Shift+V` | `⌘C` / `⌘V` | Copy / paste in terminal (`Ctrl+C`/`V` optional, on by default on Windows) |
| `Ctrl+Alt+Shift+V` | `⌘⌥⇧V` | Open Clipboard History (works inside terminal) |
| `Ctrl+Shift+F` | `⌘F` | Search in terminal |
| `Ctrl+Shift+Up` / `Ctrl+Shift+Down` | `⌘⇧Up` / `⌘⇧Down` | Jump to previous / next shell prompt (OSC 133) |
| `Ctrl+=` / `Ctrl+-` / `Ctrl+0` | `⌘=` / `⌘-` / `⌘0` | Increase / decrease / reset terminal font size |
| `Ctrl+Click` | `⌘Click` | Open link or file path in terminal |
| `Ctrl+Shift+S` | `⌘⇧S` | List the links and paths in view (terminal) |

## Projects, AI Agents & UI

| Linux / Windows | macOS | Action |
| --- | --- | --- |
| `Ctrl+Shift+A` | `⌘⇧A` | Jump to next waiting AI agent (cross-window) |
| `Ctrl+Shift+Backspace` | `⌘⇧Backspace` | Jump back from agent |
| `Alt+1` – `Alt+9` | `⌥1` – `⌥9` | Jump to pinned project 1–9 (fixed; outside terminal) |
| `Ctrl+Enter` | `⌘Enter` | New terminal in focused project row (Projects view) |
| `Ctrl+Shift+G` | `⌘⇧G` | Git changes of the current project |
| `Ctrl+B` | `⌘B` (works inside terminal) | Toggle sidebar |
| `Ctrl+Shift+B` | `⌘⇧B` | Toggle SFTP side panel (SSH tabs) or sidebar (other tabs) |
| `Ctrl+,` | `⌘,` | Open Settings |
| `Ctrl+Shift+L` | `⌘⇧L` | Lock vault immediately |

## File Manager, Editor & Remote Desktop

| Shortcut | Context | Action |
| --- | --- | --- |
| `G` letters (`C` `P` `Shift+P` `F` `A` `N` `B` `W` `R`) | Git changes, focused project | The same as after `Ctrl+Shift+K` `G`; not in text fields |
| Arrows, `Space`, `Enter`, `D`, `/` | Git changes, file list | Move, stage / unstage, open the diff, discard (asks), filter (shown from six files on) |
| `Ctrl+Enter` | Git changes, message | Commit |
| `P` / `X` / `C` / `R` / `Delete` | Transfers | Pause or resume all / cancel all (asks) / clear finished / retry / remove |
| `F6` / `F7` / `Delete` / `Space` | File Manager | Copy to the other side / New folder / Delete / Preview |
| `Ctrl+C` / `Ctrl+X` / `Ctrl+V` | File Manager | Copy / cut / paste files |
| `Ctrl+F` or `/` | File Manager | Filter file list |
| `F2` / `F5` | File Manager | Rename selected item / Refresh pane |
| `Ctrl+S` / `Ctrl+F` | Built-in Text Editor | Save file / Find in file |
| `Shift+F10` | Terminal / Tabs / Lists | Open context menu |
| Arrows, `Home`, `End`, `Enter` / `Down` | Tab strips | Move, jump, go into the content |
| `Enter` / `F2` / `Ctrl+D` / `Delete` | Session list | Connect / Edit / Duplicate / Delete |
| `Ctrl+Alt+Home` | VNC / RDP Tab | Release grabbed keyboard from remote desktop |

## macOS Notes

- `⌃Tab` / `⌃⇧Tab` intentionally keep `Control` so they do not conflict with macOS `⌘Tab` app switching.
- Left and right `Option` keys can be configured independently as `Meta` in **Settings → Terminal**.
- `⌘Q` triggers quit confirmation via XAXA's custom menu; Dock → Quit bypasses confirmation (see [Known Limitations](KNOWN_LIMITATIONS.md)).
