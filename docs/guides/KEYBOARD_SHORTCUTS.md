# Keyboard Shortcuts

29 application shortcuts can be rebound in **Settings → Shortcuts** (with live key recording, conflict detection, and one-click replace). Three of them have no default key: **Start / stop recording**, **Toggle multi-exec** and **Show projects**. Shortcut handling ignores keystrokes during IME composition.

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
| `Ctrl+Click` | `⌘Click` | Open link in terminal |

## Projects, AI Agents & UI

| Linux / Windows | macOS | Action |
| --- | --- | --- |
| `Ctrl+Shift+A` | `⌘⇧A` | Jump to next waiting AI agent (cross-window) |
| `Ctrl+Shift+Backspace` | `⌘⇧Backspace` | Jump back from agent |
| `Alt+1` – `Alt+9` | `⌥1` – `⌥9` | Jump to pinned project 1–9 (fixed; outside terminal) |
| `Ctrl+Enter` | `⌘Enter` | New terminal in focused project row (Projects view) |
| `Ctrl+B` | `⌘B` (works inside terminal) | Toggle sidebar |
| `Ctrl+Shift+B` | `⌘⇧B` | Toggle SFTP side panel (SSH tabs) or sidebar (other tabs) |
| `Ctrl+,` | `⌘,` | Open Settings |
| `Ctrl+Shift+L` | `⌘⇧L` | Lock vault immediately |

## File Manager, Editor & Remote Desktop

| Shortcut | Context | Action |
| --- | --- | --- |
| `Ctrl+F` or `/` | File Manager | Filter file list |
| `F2` / `F5` | File Manager | Rename selected item / Refresh pane |
| `Ctrl+S` / `Ctrl+F` | Built-in Text Editor | Save file / Find in file |
| `Shift+F10` | Tabs / Lists | Open context menu |
| `Ctrl+Alt+Home` | VNC / RDP Tab | Release grabbed keyboard from remote desktop |

## macOS Notes

- `⌃Tab` / `⌃⇧Tab` intentionally keep `Control` so they do not conflict with macOS `⌘Tab` app switching.
- Left and right `Option` keys can be configured independently as `Meta` in **Settings → Terminal**.
- `⌘Q` triggers quit confirmation via XAXA's custom menu; Dock → Quit bypasses confirmation (see [Known Limitations](KNOWN_LIMITATIONS.md)).
