# Changelog

All notable changes to XAXA Terminal are documented in this file.

## [Unreleased]

### Added

- **Linux**: package repositories for Debian, Ubuntu, Fedora and openSUSE. Add one once and new versions come with your system updates; the app then no longer asks you to download them. The commands are in the README.

### Fixed

- **SSH**: a tunnel whose program stops reading holds up the terminals and transfers of its connection far less often. A server whose key changes in the middle of a session is disconnected.

### Security

- **Linux**: a single malformed D-Bus message can no longer cut the app off from desktop notifications and the single-instance check, or use up its memory (zbus update).

## [0.9.41]

### Added

- **AI Bridge**: local AI agents (Claude Code, Codex, OpenCode and other MCP clients) can work on SSH sessions you allow, without ever getting a password or key. Off by default. Each session can be closed, read-only, ask every time, or open; commands known to be destructive always ask, and the question shows the whole command, the server and what a file held before. One button ends everything and turns the bridge off. Turn it on in Settings.
- **Links in every terminal**: `Ctrl`+click opens web addresses and file paths, also ones that wrap over several lines. In an SSH session a path opens in the file panel. `Ctrl+Shift+S` lists the links in view for the keyboard.
- **Agents without status reports** are recognized by their process on Linux, and Settings has ready-made status hooks for several agents.

### Changed

- **The file editor** is as large as the Git changes window and wraps long lines, each with its line number. `Ctrl+F` goes to the first match while you type, marks all of them and shows which one you are on; `Enter` / `F3` and `Shift` with them go forward and back.

## [0.9.40]

### Added

- **A key menu for everything.** `Ctrl+Shift+K` (`⌘⇧K` on macOS) opens a small menu from anywhere, also from a terminal; the next one or two keys run an action: `G P` pulls, `G N` creates a branch, `T R` renames the tab, `F C` copies files to the other side. It has groups for Git, tabs, panes, files, sessions, transfers, side panels and remote desktops, lists only what works right now, and the leader key can be changed in Settings. `Z` in it runs the action of the last message, such as Undo.
- **Moving between tabs with the arrows**: `Ctrl+Shift+Left` / `Ctrl+Shift+Right`, or `T` in the key menu and then the arrows. Text fields and remote screens keep these keys. On every tab strip the arrows, `Home` and `End` move, `Enter` or `Down` goes into the content.
- **Git changes by keyboard**: `Ctrl+Shift+G` opens the changes of the current project. In the dialog the arrows choose a file, `Space` stages, `Enter` opens the diff, `D` discards after a question, and the letters of the Git group work alone. They also work on a focused project in the sidebar.
- **New branch**: in the Git changes dialog, the project menu and the key menu. The project menu also has Pull and Push.
- **Keys are shown where the actions are**: in menus, tooltips, the command palette and the shortcut list, in the form of your system. File menus also have Copy, Cut and Paste.
- **More in the command palette**: file, remote desktop and toolbar commands of the tab in view, all tabs, the active tab's menu, session search and quick connect.

### Changed

- A view-only remote screen lets the app's shortcuts through. While a remote screen keeps the keyboard, its toolbar says how to release it.
- Reconnecting a live session and opening something else in a busy pane ask first in the same cases as closing a tab. So do more than 10 logins at once, and line breaks typed into a remote desktop.

### Fixed

- **File conflicts**: every conflict in a batch is asked about. Before, only the first was, and the rest were skipped. Files left out, also inside merged folders, are always reported with their number.
- **Moving files** deletes the original only on the connection that copied it, and says when it was kept. When a closing panel cuts an action short, a message says how many items are left. Retry is offered only where it can help, and a file that already exists offers Overwrite.
- **Unsaved text**: pressing `Esc` several times no longer closes the editor or a form without its question. What you type while a save runs is kept. An edit conflict leads to its review, also with the file panel closed.
- **Double clicks**: a double click on Discard no longer deletes the file, one on X no longer throws a form away, and one on Trust no longer trusts the next server's key unread.
- **Late answers**: a code, host key or restore that comes back late no longer touches the next dialog, and nothing opens over the lock screen.
- **Tabs** survive a lock while they connect, a tiled tab stays when its first server fails, and dragging a tab or using its menu follows that tab when others close.
- **Sessions**: group defaults, bulk delete and bulk edit survive a failed save and name what is left. A key or proxy password changed in the form takes effect on Save. A link or quick connect no longer changes an open form.
- **Git**: the first push of a new branch works: it creates the branch on the remote and tracks it (Git 2.37 or newer). Worktree dialogs stay open while git works and say what happened. An unsent commit message is kept until the app closes.
- **Terminal and Multi-exec**: a paste question in a hidden pane no longer blocks the shortcuts, a second paste keeps the first text, and a pane that reconnects joins the broadcast at the next line. Snippets with variables go to the terminal they were started for.
- **Tunnels**: one that fails is reported without the Tunnels tab open, and the form no longer changes to another server.
- **Undo**: a deleted snippet, session, clipboard entry or recipe can be brought back, also after its panel closed. Messages work while a dialog is open.
- **Git changes with large files**: going from one file to the next no longer stalls. The lines in view are drawn first, the neighboring files are read ahead, and a file you come back to shows at once.
- **Git changes: switching branches** asks for a choice from a menu. Before, an arrow key on the list was enough to check out another branch.
- **Animations turned off in the system**: a terminal takes the keyboard again right after a tab switch. What you typed could be lost, often on remote and virtual Windows machines.
- **Shortcuts** also work with keys that another program sends, such as macro or dictation software.
- **Quitting**: installing an update asks the same question as closing the window.

## [0.9.39]

### Fixed

- **Windows: the app stays visible after a restart or an update.** After restarting from the app, after an update, or with a "start minimized" marker left by an older version, it could run without a window. It opens now. If the first picture does not appear, the window repairs itself.
- **Windows: no white window at the start.** The window has the color of the theme from the beginning and opens when its page is loaded.
- **FTP: deleting a folder no longer deletes what a link in it points to.** Some servers list such a link as a folder, and its target was emptied, wherever it was on the server. A folder is now entered only with proof that it is one. If the server gives none, nothing inside is deleted and the message names the folder. Full folders on FileZilla Server and BusyBox can be deleted.
- **FTP: replacing a file** no longer falls back to writing over the original when the server refuses the data connection or is full. Before, the file could be left empty or cut short. On servers that do not let the app keep the permissions, files are still replaced in place.
- **FTP: stopping an upload that replaces a file** no longer leaves the old file under its backup name. The exchange is finished or undone, and if the connection drops at that moment, the message names every backup.
- **WebDAV: a file changed by someone else is no longer overwritten** on servers that ignore the condition sent with the upload (rclone and nginx, for example). A cancelled upload keeps the old file, and if the server fails to replace a file, the uploaded copy stays and the message names it.
- **WebDAV and S3: a download that the server cut short** is reported as an error. Before, it could be saved as complete, replace a good local file, or be saved back from the editor.
- **Moving a file that changed during the transfer** keeps the original. Before, the newer version was deleted.
- **S3: replacing or copying an object** keeps its storage class and tags.
- **S3: a typed address** opens a saved session only if server, port and bucket are the same. Before, the saved keys could go to another server.
- **Multi-exec**: production sessions (red) never join by themselves, also not when opened from an empty cell or by a split. Telnet and serial sessions count too. What you join by hand stays joined after a reconnect.
- **Git changes dialog** keeps its size and its content while git answers. The worktree and file restore dialogs no longer grow either.
- **Projects in WSL**: a notice from wsl.exe no longer hides why git failed, and a project saved on a mapped drive that is a WSL folder opens in its distribution.
- **Resetting the vault** clears every window and the list of agent notifications. Before, another window could keep the old tabs and save them into the next vault. The dialog now says what is kept.
- **SSH**: Cancel during a reconnect frees the tab at once, slow connections are no longer closed after switching windows, an SSH agent that hangs up no longer ends the login, and servers that allow only one session open their shell.
- **SFTP**: compressing thousands of selected files works, saving in the editor works again after the server closed the file channel, archives with non-English names can be extracted, and opening a pipe or device no longer blocks other file actions. SCP downloads files with a backslash in the name. A folder transfer that fails no longer leaves temporary parts of its other small files on the server.
- **File manager**: copying a local folder skips entries that may not be read and names them, the sync preview keeps extra folders that still hold excluded files, and opening the rename box no longer changes a name with spaces at its ends.
- **FTP connections**: servers that want the TLS session resumed no longer refuse later files, passive mode is used again when active mode does not work, and active mode is tried when the server refuses passive mode. Only a refused login asks for the password again, and a server that refuses unencrypted logins says to choose FTPES or FTPS.
- **FTP folders**: a folder that cannot be opened is no longer shown as empty, text in a listing no longer shows up as a file, and uploading a folder skips a subfolder that is a link or a file on the server instead of stopping everything.
- **WebDAV**: pasted addresses open the right folder, encoded paths (%20, %40) work, incomplete listings are reported, and common refusals have a clear message.
- **S3**: deleting many objects goes on after a refusal and names what is left, and parts that timed out on the server are sent again.
- **RDP and VNC**: automatic reconnect stops when sessions end right away, a frozen picture after opening many terminals or desktops is drawn again, moved windows leave no old pixels, and clicks hit the right pixel when the picture is enlarged.
- **RDP**: text copied right before switching tabs is not lost, Caps Lock and Num Lock are no longer sent twice, .rdp files keep the sound and microphone settings, and a message says when the server supports no resizing or clipboard. With the built-in engine, sound no longer ends the session when the desktop size changes.
- **VNC**: the picture is complete again after unlocking, also if the connection was made while the vault was locked or was busy when it locked. A higher quality also sharpens what is already on the screen, characters typed with Option on macOS arrive as characters, and Ctrl+V with a copied image says that only text can be pasted.
- **Telnet**: passwords no longer appear on the screen with local echo on, output after Ctrl+C is shown at once, imported user names are sent, and a restart uses the address of the edited session.
- **Serial**: a closed port is free at once, the list shows only ports that exist, a typed device is never replaced, and a tab says that it is connecting and why reopening fails.
- **Auto-respond rules** answer a prompt that is already waiting. Rules that trigger each other stop after 200 answers.
- **Menus**: a second click on a menu's button closes the menu everywhere: in the RDP and VNC toolbars, the sidebar, the transfer list, the file panes and Projects. A menu never covers its button. In a small RDP window, that second click could send Ctrl+Alt+Del to the server.
- **Terminal toolbar**: the close button of narrow panes and the layout picker stay reachable, and recording says why it did not start.
- **Status bar**: agents that wait, failed or finished in other windows are all reachable, and a WSL distribution that answers late no longer disappears from the count. With Multi-exec on, its buttons no longer overlap in a narrow window: "All", "None" and the terminal usage show only where there is room.
- **Settings**: line height and font names can be typed as they are, an import keeps "also apply the settings", and turning on background download fetches an update that is already known.
- **SSH config import** links a jump host only if its user and port match.
- **Cut texts**: the flow control names of serial sessions, long shortcuts and the recording mark in the status bar are shown in full.
- **Snippets**: Compose says why a command with a tab character cannot be sent.

### Changed

- **Serial ports on Windows** open with DTR and RTS on, as on Linux. Boards that need DTR send their data now, but boards such as the Arduino Uno restart when the port is opened. This was not tried on a real adapter yet.
- **Telnet local echo** pauses while the server announces that it echoes.
- **RDP and VNC pictures** pause while the window is minimized or the vault is locked, and are complete again afterwards.
- **Screen recordings** end when the vault locks. The file is finished, and the result is shown after unlocking.
- **"Receive remote clipboard"** of VNC is now called "Clipboard sync", because it works both ways.
- **The CPU use of WSL terminals** is measured with far less work: about 0.03 s instead of one second of CPU time every 5 seconds.

## [0.9.38]

### Fixed

- **Locking the vault** no longer waits for a slow or missing drive: after 5 seconds it locks anyway. Unlocking right after the computer wakes up no longer locks it again, a reset locks every window, and the host key dialog closes with the lock.
- **Several vaults**: each vault keeps its own history and clipboard list. Before, switching vaults overwrote the other one's.
- **Moving a terminal to another window** keeps the output printed during the move, the screen of a full-screen program (vim, htop) and its modes, such as mouse support. A tab moved into a window no longer joins its Multi command by itself, and tabs can be detached again after a failed attempt.
- **Multi command** sends pasted text and special keys the way each pane's program expects them.
- **Searching in a terminal**: "Whole word" finds every match, typing starts at the newest match instead of the oldest, matches no longer overwrite the clipboard with "copy on select" on, and opening the search keeps the selection.
- **Closing a tab window or quitting** saves its history, clipboard list and deleted snippets first.
- **Font sizes and other numbers in Settings** can be typed. Before, typing a font size ended at 36.
- **Settings search** opens the best match and marks it.
- **"Reset category" on General** also turns off starting with the system. "Modified settings only" shows the default value instead of "null".
- **Speed limits** apply at once, also to running transfers and in every window. Before, typing a limit could stall transfers for minutes, and opening a tab window ended "limits paused".
- **Muted tabs** no longer send any notifications.
- **Font names with digits or special characters**, such as 0xProto, work as the terminal font.
- **Programs that ask whether the terminal is light or dark** get the right answer with the light theme of the app, where terminals stay dark. Before, they could choose dark text for a dark background.
- **OSC 52 "Read & write"** can read the clipboard on Linux.
- **"Lock remote screen when idle"** is sent once, not again after every idle period.
- **CPU and memory of local terminals** in the status bar: on Windows and macOS, commands that already ended count too (a build is many short ones). Memory no longer counts shared libraries once per process, so it is lower than before. A WSL distribution that does not answer no longer causes an impossible CPU value.
- **Status bar menus** open above their button, show current numbers while open, and close with a second click.
- **Tunnels**: the list shows saved tunnels as soon as a new connection opens them, and rows keep their order.
- **Projects**: the count of uncommitted files follows `status.showUntrackedFiles`, repositories with the reftable format show their branch, times go on in windows without the focus, and the note about several agents working in one repository counts them all.
- **Projects on a drive that stopped answering** no longer use up more and more threads.
- **Renaming a tab or pane** no longer takes the focus from what was clicked, dividers between panes stay under the pointer, and closing a pane moves the focus to its neighbor.
- **Links and folders opened from the AppImage** start other programs without the AppImage's own environment.
- **Update checks** that fail are tried again after an hour instead of a day.
- **X11 test** in Settings tries the display that connections use.
- **A synced vault whose password was changed on another device** is reported. Before, this device showed old data without a word.

### Changed

- **Switching between light and dark** is about three times faster with many terminals open: with 8 tabs 90 ms before, 30 ms now, and with Settings open 124 ms before, 38 ms now (measured with WebKitGTK).
- **The Projects view** runs git less: slow repositories are read less often, one watcher serves all windows and terminals in a repository, and a WSL distribution whose terminals have ended can go to sleep.
- **History** opens faster with many closed tabs in it, and copying some long texts no longer freezes the window.
- **Exporting and importing the vault** no longer blocks the rest of the app.
- **Hidden tabs** do no work for search, keyword highlighting and theme changes, and animations stop while the app is locked.
- **The status bar** measures local terminals only while the numbers are visible, and long transfer queues are counted a few times a second instead of on every change.
- **File versions** sealed with an old password can be cleared, and ones left without an owner are removed after 30 days.
- **"Terminal bell"** in Settings is now called "Terminal bell and long commands", because it controls both.

## [0.9.37]

### Fixed

- **Tunnels**: a program that stops reading its tunnel (a paused download, a suspended process) no longer freezes the terminals and file transfers on the same connection, and the check after switching back to the window no longer closes that connection.
- **Large downloads through a tunnel on Windows**, and VNC and RDP through a jump host, use the full speed of fast distant connections. So do direct VNC and RDP connections.
- **VNC on a busy window** shows a recent picture instead of working through up to 96 MB of old frames.
- **RDP on a busy window**, and the windows of other monitors in RDP, do the same. A monitor window that draws slowly no longer grows the memory of the app without a limit.
- **VNC picture quality** no longer drops because the window was busy.
- **Text copied on a VNC server that sends Windows line ends** is no longer sent back to it.
- **Large remote cursors** (over 128 pixels) are shown smaller instead of as the default arrow, in VNC and RDP.
- **Resumed SFTP uploads over 2 or 4 channels** no longer keep a gap of zeros: when the connection broke while one channel was behind the others, the resumed upload could end as done with a damaged file. Files of 64 MiB and more, only with parallel upload channels turned on.
- **SFTP compatibility mode** also transfers, lists and deletes folders one request at a time.
- **SCP downloads** are written to the disk before they replace the target, so a power loss cannot leave an empty file.
- **Transfer queue**: a queue that could not be saved is reported. Before, a restart could offer an older one without a word.
- **Large S3 uploads** no longer start over when only the last request fails or its answer is lost, and a connection that drops repeats pieces of 16 MB instead of 64 MB.
- **Large Nextcloud uploads** wait for the server to join the pieces when a proxy gives up first (504). Before, the pieces were deleted while the server still read them, and the file was sent again. A retry first looks whether the file is already there.
- **Replacing a large file on Nextcloud** goes in pieces too, so a dropped connection no longer costs the whole upload. A file that changed there in the meantime is still not replaced.
- **S3 and WebDAV downloads with a speed limit** go on after a dropped connection instead of starting over.
- **Renaming S3 folders** survives a busy server: each copy is tried again before everything is undone.
- **FTP servers that allow one login**: after a cancelled or cut-off transfer the old session is closed before the next login, so the server no longer refuses it, and measuring the faster data mode no longer blocks browsing.
- **FTP connection limits**: when a server refused more sessions once, the connection tries one more every two minutes instead of keeping the lower number until the app restarts. "Simultaneous transfers" now also limits the extra sessions of folder transfers and deletes.
- **FTP uploads of folders with many files** no longer slow down with the number of files already there, and a file whose name differs only in upper and lower case no longer lends its permissions to another.
- **FTP previews** no longer block browsing while a large file loads.
- **Terminals in the tray or a minimized window on Linux**: programs with a lot of output no longer slow to a crawl until the window is shown again (WebKitGTK 2.42 or later).
- **Split tabs on Linux**: a pane without the focus is no longer blank after switching to another tab and back.
- **Session logs of local terminals** no longer lose parts of very fast output.
- **Telnet**: the NUL that servers send after a carriage return no longer ends up in session logs.

### Changed

- **Terminals** use less processor time while a local program or a serial line prints fast, and scroll faster in shells that mark their commands. The jump between prompts covers the last 500 commands (2000 before), and "Copy last command output" looks through the last 50.
- **Telnet** output is no longer held at about 7 MB/s, and ZMODEM checks its data faster.
- **RDP over several monitors**: the main window only receives the picture of its own monitor.
- **RDP** needs less processor time: small changes far apart (a clock and a text cursor) are sent as they are instead of as one large picture, H.264 4:4:4 frames are no longer drawn twice, and an idle session reports nothing. Without FreeRDP (Windows, macOS), pictures are decoded faster with ironrdp 0.19, which also brings its security fixes.
- **FTP folders** are scanned, created and deleted over several sessions, and files up to 16 MB (1 MB before) are shared between them. With 20 ms of delay and 4 sessions: deleting 1000 files took 23 s before and 6 s now, 20 files of 4 MiB upload in 0.4 s instead of 1.5 s and download in 0.4 s instead of 1.1 s. A session that drops on the way is replaced.
- **Single FTP files** need fewer round trips: a session just used is not checked again, size and time come from the listing (MLSD), and replacing a small file that everyone may read opens one data connection instead of two.
- **Small files**: over SFTP, S3 and WebDAV, up to 8 files of 1 MB or less transfer at once. A limit set in the profile holds as before, and so does "Simultaneous transfers" set to 1.
- **Long transfer queues** no longer make the window stutter. With 2000 finished transfers in the list (measured in a test environment), adding 2000 more took 11 s before and 0.03 s now, clearing them 8 s before and 0.04 s now.
- **SFTP uploads into large folders** start sooner: only the names being uploaded are checked, not the whole folder.
- **S3**: uploading a new file and renaming a folder take one request less per file, deleting large folders sends 3 batches at once, and servers without batch delete get 8 single requests at once.
- **WebDAV folders** are listed without asking for the quota of every subfolder, and compressed where the server supports it.
- **Deleting or moving many selected files** over SFTP, S3 and WebDAV handles 8 at a time.
- **Folder comparison (sync preview)** reads up to 8 folders at once over SFTP, S3 and WebDAV, and both sides at the same time.
- **SFTP uploads to distant servers** are faster (OpenSSH with 20 ms of delay): 40 files of 4 MiB 2.7 s before, 1.7 s now; 1000 small files 9.5 s before, 7.6 s now; one file of 100 MiB 1.58 s before, 1.35 s now.
- **Copying files on one SFTP server** is done by the server itself where it can (OpenSSH 9.0 and later), so the data no longer goes through this computer.
- **Deleting, changing permissions of and moving SFTP folders** with many entries, and opening folders full of links, take fewer round trips.
- **Saving a file edited over SFTP** sends it in larger pieces (50 MiB with 20 ms of delay in a test client: 2.4 s before, 0.7 s now).
- **Opening an SSH terminal and signing in with a key file** take fewer round trips to the server.
- **Old SSH servers**: signing in with several RSA keys no longer waits a second for each key.
- **Server status** reads the list of listening ports only while its panel is open, which takes most of the load off the server.
- **VNC over distant connections**: servers without continuous updates (x11vnc and others) are asked for the next picture while one still arrives, instead of a round trip later.
- **VNC sharpening after a pause** asks only for the part of the screen that was compressed with losses, and for nothing when there is none.
- **VNC decoding**: compressed screens unpack 1.4 to 2.2 times faster (measured on test screens), and one screen reaches the window in a few messages instead of 30 to 130.
- **Type clipboard in VNC** sends 16 characters at a time instead of one key event per request.
- **Compression with a jump host** no longer compresses the same data twice.

## [0.9.36]

### Added

- **Opening the vault from its backup**: after a wrong master password, the unlock screen offers the backup with its date. It needs the password the backup was made with, and the vault file that did not open is kept.

### Fixed

- **Fast typing on Windows**: keys can no longer reach the shell in the wrong order.
- **Keyboard and mouse in RDP and VNC**: keys and clicks can no longer reach the server in the wrong order, which could leave a key held down.
- **FTP and FTPS downloads on Windows** use the full speed of fast connections. 100 MB with 20 ms of delay: FTP from 11.6 to 84 MiB/s, FTPS from about 10 to 56 MiB/s (FTPS measured with a test client).
- **Large S3 and WebDAV downloads** use up to 8 connections. 512 MiB with 30 ms of delay on Linux: S3 3.3 s before, 1.5 s now; WebDAV 5.3 s before, 2.5 s now. When a server refuses the extra connections, the download goes on with one.
- **Nextcloud uploads** send four pieces at once (200 MiB with 30 ms of delay: 9.3 s before, 3.7 s now), and small WebDAV files download with one request less.
- **SFTP folders with many small files** transfer faster (1000 small files down on a local test server: 660 ms before, 296 ms now).
- **Large SFTP downloads on Windows** use a bigger receive buffer, which helps on distant servers.
- **Dragging files out on Windows**: files dropped on the desktop or an Explorer folder now download straight into it. Before, Explorer copied every file a second time after the download and showed its own copy dialog. Other targets (another app, a zip folder) work as before.
- **FTP transfers after quitting**: with a saved session, downloads and most uploads that replace a file go on where they stopped when the transfers are restored. Uploads of new files, those the server only lets write in place, and downloads from servers that give no file time start from the beginning. Answering no deletes the partial files, on the server at the next connection to that profile.
- **FTP keep-alive**: a transfer that starts during the keep-alive check no longer opens an extra login, which could go over the server's limit.
- **S3 uploads that replace an object** stop when its type and caching cannot be read. Before, these were lost without a word.
- **S3 endpoints with an IPv6 address** work.
- **S3 and WebDAV downloads on Windows** refuse names that Windows cannot store. Before, such a file could replace another one (`a.txt.` replaced `a.txt`).
- **SFTP folder transfers** skip files that another program has locked, and files whose place is taken by a folder, and name them at the end. Before, they ended the whole transfer.
- **SCP uploads** keep the old file until the new one is complete, except on servers that allow only `scp`. They no longer time out on slow links.
- **Editing in an external editor**: a save made just before **Stop** is uploaded instead of lost.
- **Long transfer queues** no longer freeze the window: thousands of transfers can be started, paused, resumed or cancelled together, and the list stays responsive while hundreds of small files finish.
- **Big files on unstable connections** go on after a drop as long as they move forward in between. Before, a transfer gave up after a few drops in all.
- **Files dropped outside the window** on KDE: when a file already exists, the app comes to the front with its question instead of asking behind the other window.
- **Uploading many files into a big or distant folder** no longer lists that folder over and over during the transfer.
- **The transfer log** keeps the entries of other windows.
- **Closing a terminal tab** no longer sends Enter to the shell, which could run a half-typed command or answer a waiting question.
- **Programs that outlive a closed tab** no longer keep its reader running in the background.
- **First login to a Windows SSH server**: the file pane waits long enough while Windows creates the user's profile.
- **Telnet**: the last output before the server closes the connection is no longer lost.
- **SSH config import** understands single quotes, escaped spaces and `%n`, and keeps the quotes of a `ProxyCommand`.
- **Local tunnels (`-L`)**: small answers no longer wait about 40 ms.
- **RDP with the built-in engine**: a malformed message from the server ends that session with an error instead of closing the whole app.
- **RDP clipboard**: what was copied on the server is no longer replaced by older text from this computer after a tab switch.
- **RDP picture** continues on its normal path after the window was busy for a while.
- **Hidden RDP tabs** on the built-in engine ask the server to pause the picture, like VNC tabs.
- **VNC clipboard from Windows**: pasted text no longer gets doubled line ends, and text copied on the server is not sent back to it.
- **VNC keys** held while a session closes (Ctrl, Shift) are released on the server.
- **VNC memory**: pictures no longer pile up while the window is busy.
- **Vault sync**: changes that arrive from another device while you unlock, change the master password or move the vault folder are merged. Before, the next save could overwrite them.
- **Changing the master password** no longer reports an error when only the system keychain fails. The password was already changed; the app now says that this device stopped remembering the vault.
- **Importing many sessions** saves them all at once and takes a moment instead of a long wait.
- **WinSCP and PuTTY sessions** with non-ASCII names are imported correctly.
- **Restoring a deleted session** works when its jump host can no longer be used.
- **Git Pull** never runs a merge driver set up by the repository.
- **Commit form in the Git changes dialog** stays visible in small windows.
- **Deleting a session with the keyboard** moves the focus to the next row instead of losing it.
- **Command palette**: long names and commands show in full on hover, and screen readers are told when nothing was found.
- **Disabled settings**: the help text that says how to turn them on is readable.
- **Focus rings** are no longer cut off in the settings, status bar, diff view and path bar.
- **Help texts** match what the app does: default SSH keys, automatic FTP reconnect, external editing on every protocol, what is stored to restore tabs, and which transfers go on after a restart.
- **Turkish texts** are more natural and use one wording and tone. Wrong labels in other languages are corrected (German plurals, "Incomplete" in the transfer log).

### Changed

- **VNC decoding** of ZRLE and Tight pictures with few colors does less work.

## [0.9.35]

### Added

- **"Checking what is already there"** is shown while a paused SFTP transfer looks for the point to go on from.
- **Transfers after a restart**: restored uploads and FTP transfers go on from what they had already sent, like downloads.
- **Time elapsed** in the transfer list, next to the time left. It goes on after a pause instead of starting over.
- **"Preparing"** is shown while a transfer is still listing, measuring or checking.
- **Closing terminals from the Projects view**: terminal rows (and projects with a single terminal) close with an × button, a middle click, `Delete` or **Close terminal** in their menu. A toast offers to reopen the closed terminal as a new shell in the same folder.
- **Download to desktop / Download to folder…** in the remote file menu.
- **Vault conflict copies**: when a sync tool leaves a conflict copy next to `vault.xaxa`, the app says so and offers to merge it. The merged copy is kept as `*.merged`.
- **VNC clipboard sync** also sends the text copied on this computer, like RDP. Before, it only received.
- **Connect directly**: a session can skip its group's jump host.
- **Save session for every protocol**: quick FTP, S3, WebDAV, VNC, RDP and Telnet connections can be saved from their tab.

### Fixed

- **ZMODEM** (`rz`, `sz`) is many times faster on connections with delay, shows its progress, repeats damaged data instead of stopping, and works on serial ports.
- **ZMODEM downloads** suggest the file's name and replace an existing file when the save dialog was told to. Cancelling ends `rz` or `sz` too, so the terminal is free at once, and the result is shown in any tab. A complete file is no longer thrown away when `sz` exits without its last two bytes.
- **zsh history on macOS** is saved to your own history file again, not to a temporary folder.
- **Serial ports** open in one tab only on Linux and macOS as well; a second one said nothing and took part of the output. A port in use, a missing permission (`dialout`, `uucp`) and a device that was pulled out are named.
- **Serial settings** (line end, hex view, local echo, reopen on disconnect) are kept in the session. The line end also applies to pasted text, snippets and broadcast input.
- **Serial tabs** whose device is not plugged in come back after a restart and can be reopened, instead of disappearing.
- **Telnet** shows that it is connecting and has a local echo option. Telnet and serial tabs say why a session ended, and large outputs are drawn with less work.
- **Recordings started by hand** go on in a new file after a reconnect instead of ending without a word.
- **Jump hosts for VNC and RDP** ask for what they need (new host key, password, one-time code) instead of failing.
- **AltGr characters in VNC from Windows** (`@ # { [ ] } \ |` on Turkish and other layouts) no longer arrive as Ctrl shortcuts.
- **Dead keys and input methods in VNC** (`^` + `e`, `~`) send the composed character on Windows and Linux.
- **Cmd shortcuts from macOS** no longer leave the letter pressed in VNC and RDP, and the keypad types digits in RDP.
- **VNC over slow or distant links**: the frame rate no longer drops with the delay on servers that support Fence, the lossless refresh is skipped at low quality, and a burst of images no longer locks the quality to **Lossless**.
- **Background VNC tabs and minimized windows** stop receiving the picture; it is refreshed when they are shown.
- **Copying more than 2 MiB on a VNC server** no longer ends the session. Sent text stays available after switching tabs.
- **Large VNC desktops** (3×4K, 8K) open.
- **VNC servers with an unsupported sign-in** (macOS Screen Sharing without a VNC password) say what to turn on.
- **VNC quality and clipboard choices** stay after a reconnect or a move to another window.
- **Signing out of Windows over RDP** no longer signs in again. Sessions ended by an administrator, a time limit or another connection are not reconnected either.
- **Ctrl+V in RDP** pastes what was just copied, also when pressed quickly or right after connecting, and no longer steals the focus on GNOME Wayland. When an image or file was copied, the old text is not pasted and a notice says that only text is sent.
- **RDP on high-resolution screens** is sharp in **Auto** mode, keeps its scale when the window moves to another monitor and starts at the size of the window.
- **RDP recordings** cut off by a lost connection are saved instead of reported as failed.
- **Memory after RDP sessions (Linux)**: it no longer grows with every session that was opened and closed. Closed sessions left freed memory with the app, about 8 MB each.
- **Native FreeRDP** asks again after a wrong password, saves the password only after a session that worked, and shows why FreeRDP stopped.
- **Dead connections** (Wi-Fi gone, laptop slept, server powered off) are noticed after about a minute in SSH, VNC, RDP, Telnet and FTP, also in the middle of an upload. Before, the screen could stay frozen for 15 minutes without reconnecting.
- **Servers that want a key and a password** (`AuthenticationMethods publickey,password`) can be used: the password is asked after the key is accepted.
- **A key the server rejects** shows the error with **Edit session** instead of asking for a passphrase that could not help.
- **Default key files**: when the SSH agent is missing or has no accepted key, unencrypted `~/.ssh/id_ed25519`, `id_ecdsa` and `id_rsa` are tried like `ssh` does.
- **Jump host chains**: the one-time code dialog names the host that asks and fills in that host's code.
- **ProxyCommand** gets two minutes, enough for a browser login, and what it printed is shown when it times out.
- **Several tabs with one-time codes** reconnect by themselves: each waits for a code of its own.
- **Agent forwarding**: parallel signature requests are asked one after another instead of being refused.
- **Tunnels come back after a reconnect**, also the ones opened by hand; a `-R` port the server still holds for the old session is tried again. Saved tunnels also start for split panes and SFTP tabs, and a second tab of the same session no longer reports "already in use".
- **Tunnel errors**: the list shows why connections through a tunnel fail, for example a closed target port.
- **Server details**: the `-L` button reaches services that listen on one address only, picks another local port when the port is taken, and follows tunnels stopped elsewhere. Docker without permission is shown as an error instead of "no containers".
- **Dragging remote files out on KDE**: files dropped on the desktop or a Dolphin folder now download straight into that folder. Before, releasing the mouse before the download finished left them in the app's cache. Other Linux desktops cannot report the drop folder; there the drag bar now offers **Save to folder…**.
- **Restoring tabs offline**: tabs whose server cannot be reached stay open with **Reconnect** instead of disappearing from the saved session, and a server that does not answer no longer holds up the others.
- **Edited sessions**: opening SFTP or a pane after changing a session's server no longer uses the old server's connection, and Reconnect uses the edited settings.
- **Saved passwords** are dropped when a session's protocol or sign-in method changes, so a key passphrase or SSH password is never sent somewhere else.
- **RDP gateway in a group with a jump host** connects again; VNC and RDP sessions keep the inherited jump host when they leave the group.
- **Serial tabs** keep automatic logging and expect rules after a restart; tabs in other windows are restored too.
- **Quick connect** with `user@host` opens the matching saved session and accepts user names that contain `@`.
- **Bulk user name edits** skip S3 access keys and sessions with a linked identity.
- **Remote desktop tabs** stay open with their error when the first connection fails, so Wake-on-LAN and Reconnect are reachable.
- **S3 endpoints** typed without `https://` are saved as HTTPS.
- **Continuing an SFTP transfer** compares only the last megabytes with the source instead of reading everything back, so it goes on at once. Uploads over several channels also go on after a dropped connection, and finished files of a folder are skipped quickly.
- **Folders with photos and other mid-size files** are transferred several at a time over SFTP.
- **Pause and cancel** take effect within seconds on a connection that no longer answers, and also while folders are being created or a server is being scanned.
- **A link or file in place of a subfolder** at the target no longer stops the whole SFTP folder transfer: that subfolder is reported as skipped.
- **Servers without SFTP** (OpenWrt, Dropbear): files dropped on the terminal are sent over SCP, with progress and the speed limit.
- **Extracting an archive on the server** works with links that stay inside it (`node_modules/.bin`) and with big archives. A refused archive names the entry that caused it.
- **Dragging a folder to Explorer**: the files arrive in the order Explorer reads them, and listing the folder is faster.
- **Searching on the server** works in folders opened through a link.
- **Moving local files to another disk** copies and then deletes them instead of failing. What changed during the copy stays in the old place and is named.
- **Reopening a file in an external editor** loads the server's current version if you have not changed your copy. A window that still shows the older text cannot overwrite the newer one: its save opens the comparison.
- **The speed limit** no longer makes uploads over several channels jump in 4 MB steps.
- **Moving a folder to the other side** deletes only the files that were transferred. A file written to it, or changed, during the transfer stays.
- **Dropping files on a screen with scaling** (Linux, macOS) reaches the pane and folder under the pointer.
- **Dragging between the two panes** onto a folder row transfers into that folder, not into the open one.
- **Transfer speed and time left** are right from the first second and fall when no data arrives.
- **Sync preview** marks files that are newer at the destination and skips them unless you include them. A name that can't be synced is listed as skipped instead of stopping the whole preview.
- **Transfer list**: running and waiting transfers stay visible above hundreds of finished ones, waiting ones can be resumed together, "Clear" leaves those that will be retried, and the log is there again after a restart.
- **The status bar** also shows paused transfers and those waiting for their connection.
- **File panes** refresh after an upload that ended on a reconnected session, and big folders no longer keep listing themselves during many transfers.
- **S3 and WebDAV folders** no longer offer a drag to the desktop that could only fail.
- **S3 uploads keep the object's metadata** (type, caching, own `x-amz-meta-*`) when they replace it, and give a new object the type its name says.
- **A dropped connection during an S3 upload** repeats only the 64 MiB part it hit, not the whole file. Several parts go at once, and parts an earlier run left in the bucket are removed on the next connection.
- **Renaming an S3 folder** copies in parallel, shows its progress, can be stopped and removes its copies if it fails, so it can be tried again.
- **S3 sign-in errors** say what is wrong: a missing bucket name, no access, a wrong computer clock or expired temporary keys, instead of asking for the secret again. Buckets in another region open.
- **S3 and WebDAV servers with a certificate of their own** ask whether to trust it, like FTPS. Connected tabs can be reconnected, for example after renewing temporary keys.
- **WebDAV sign-in** names a server that only accepts Digest or needs a user name instead of asking for the password forever, and a server that answers under another path no longer shows an empty folder.
- **WebDAV uploads** whose answer was lost no longer end as "already exists". If the target really changed, **Overwrite** is offered. Nextcloud uploads show progress inside each 10 MB piece and repeat only a failed one.
- **S3 and WebDAV downloads** keep the server's date, so comparing by date works.
- **FTP drops reconnect by themselves** and the queue goes on, like SSH. One slow command no longer ends the running transfers.
- **FTP uploads into restricted folders** work when the server allows writing a file but not creating the temporary one next to it, and servers that allow a single login can transfer again.
- **FTP resume** waits until the server has stored what was still on its way, continues the files an interrupted folder transfer stopped in and skips the ones already finished.
- **FTP dates** of servers that list them in their own time zone are converted, so "newer" rules and sync compare correctly.
- **FTP names** that Latin-1 cannot hold are reported instead of being sent as `?`.
- **Deleting a folder and changing permissions** go on past an entry the server refuses and name it at the end. They show their progress and **Stop** ends them in the middle.
- **Recursive permission changes** keep folders accessible: a folder gets the execute bit wherever it is readable, so 644 no longer locks its files away.

### Changed

- **FTP folder uploads** send small files over several sessions, like downloads.
- **Projects stay in place when their last terminal closes**: the project remains as a dimmed row until the app closes; a click or **+** opens a new terminal in it. Closing a project terminal shows another terminal of the same project first, then one of another project.
- **Audible bell**: it is louder and longer (it was barely audible at half volume), also sounds with desktop notifications, and plays once when chosen in Settings.
- **Shorter terminal rows in Projects**: a shell title that repeats the project folder is reduced to the program name, and Resume is an icon.

## [0.9.34]

### Fixed

- **FTP transfer integrity and permissions**: uploads over an existing regular file now use a temporary part, set the target mode before writing content and swap atomically via rename (with backup/rollback and resume); unknown permissions, symlinks or servers without `SITE CHMOD`/`APPE` fall back to in-place writes. Downloads apply remote POSIX modes to the finished file and create partial files with `0600`. Session-ending errors wrapped in `originalMoved` are classified so leases, backups and partial files are cleaned up correctly.
- **S3 and WebDAV correctness**: leading slashes in S3 keys (paths containing `//`) are preserved; `.` and `..` segments that URL normalization would redirect to another object are rejected; XML roots are validated so error or proxy responses are reported instead of empty listings; empty WebDAV path segments are preserved and `LocationConstraint` is sent outside `us-east-1`. WebDAV write methods no longer follow redirects (3xx is an error rather than a silent successful GET after a 303), while safe PROPFIND collection redirects remain same-origin only so the `Authorization` header cannot leak.
- **SSH and host keys**: OpenSSH user certificates held in `ssh-agent` are supported; `known_hosts` matching handles comma-separated glob/negation lists across stored and marked keys; vault imports conflicting with existing wildcard or negated entries are rejected; replacing a host key excludes the old wildcard key for that host without changing other hosts.
- **Vault, identity secrets and key files**: clearing a profile/identity secret only removes linked profiles' copies when the identity actually holds a shared secret; identity-bound profiles do not fall back to stale profile passwords; `hasSecret` reflects resolved identity secrets; failed key writes remove the partial private-key file.
- **Git hardening**: local fetch/pull neutralizes `uploadpack.packObjectsHook` and checks the resolved local remote; UNC and host-bearing `file://` remotes are refused (NTLM/SMB leak); `fetch.all=false` is forced; effective remote URL and single non-`origin` remote fallback are resolved correctly; change summaries and file lists deduplicate together; index specs target stage 0.
- **RDP, VNC and clipboard**: RFB 3.3/3.7/3.8 SecurityResult handling no longer desynchronizes VNC handshakes; FreeRDP progressive decoding no longer leaves the WinPR thread pool behind (+16 threads/+19 fds after RDP close) and failed IronRDP handshakes trim freed heap; RDP cursor bitmaps validate dimensions/length before encoding, and clipboard/ffmpeg helper processes are bounded (3 s), killed and reaped on hang, including clipboard reads.
- **Terminal and session state**: terminal flow control only renews the stall timeout when acks make progress; OSC 52 revalidates focus/vault/read-write state and replies for an empty clipboard; IME composition no longer triggers shortcuts, search or opens shells; multi-exec ignores mouse/wheel reports; closing tab windows waits for connection cleanup (paused transfer discard, pasted image removal) before disconnecting; transfer queue moves preserve the order of both connections for server-to-server copies.
- **File manager, editor and UI**: multi-selection chmod preserves or changes special bits per item instead of copying the first item's bits; transfer queue numbering is per visible connection; editor search uses Unicode (`giu`) matching without lower-casing index drift; Drawer/ServerStats ignore Escape during IME composition; custom RDP profile and desktop resolutions accept the backend's full 200–8192 range with localized validation strings in all 10 languages.
- **Serial, Telnet, ports and release tooling**: RFC 2217 break uses COM-PORT `SET-CONTROL`; malformed `/proc/net/tcp6` lines are skipped without panic; nightlies run the ignored glibc `trim_heap` test; EdgeDriver archives are extracted safely after path validation, all PE binaries are verified against Microsoft Authenticode, and the verified driver is placed in a clean directory; the Windows runner zip is SHA-256 verified; `latest.json` uses browser download URLs; deprecated `dialog:allow-ask` permissions are removed.
- **Soak, benchmarks and e2e tooling**: `soak.mjs` gates app-process USS/thread/fd retention (catching the RDP thread-pool leak), fails on swallowed desktop close errors and has a fixture test; the benchmark suite rejects malformed JSON/failed SSH rounds, maps legacy case names to the new dataset, and bundle budget checks cover every eager component and multi-line import; `XAXA_E2E_REQUIRE=1` errors instead of silently skipping missing lab configuration.

### Changed

- **RDP progressive/RFX decoding** runs single-threaded in FreeRDP to avoid creating the process-global WinPR pool; GFX/H.264 paths remain available (CPU-side decode may use one thread while memory returns to baseline after RDP close).
- **Documentation and constants**: FileZilla comparison docs, README protocol table, repository URL casing, soak threshold docs and the protocol capability table are updated; TS/Rust constants parity tests cover more limits.

### Added

- **Binary/image preview for S3 and WebDAV**: file managers open image previews through new `s3_read_bytes` and `webdav_read_bytes` commands, matching SFTP/FTP limits.
- **Soak review gates**: app USS retention (64 MiB), app thread/fd retention (8), the `soak-finalize` fixture test and nightly `trim_heap` coverage.

## [0.9.33]

### Fixed

- **Git security hardening**: repository/worktree config hooks (`hook.<name>.event`/`command`) are disabled for every app-run git command, automatic maintenance (`maintenance.auto`, `gc.auto`, `receive.autogc`) is turned off on commit/fetch/push and local receive-pack, and a push to a local repository also disables the receiving repository's config hooks. Repositories setting `core.worktree`, `gc.recentObjectsHook` or git-lfs command settings are refused instead of executing them; snapshot fingerprints validate every path before reading it, and `core.untrackedCache` is disabled.
- **RDP memory retention**: fixed memory released after an RDP session was not returned to the OS on Linux (glibc arena pages from FreeRDP/FFmpeg/frame buffers). Heap pages are trimmed when a session ends, including failed connections and tasks aborted by disconnect or app shutdown; idle memory after repeated connect/close rounds stays near the starting value.
- **SFTP upload durability**: folder and small-file uploads now flush (`fsync@openssh.com`) before replacing the target, and text saves/external edits flush exactly once at the end instead of potentially flushing on every pending read. A failed flush marks the part invalid, removes it and leaves the existing target untouched.
- **Safe symlink transfers**: added regression tests for safe relative symlink preservation across local and SFTP copies (rejecting absolute paths, traversal, links through symlinks and existing target symlinks); unreadable local symlinks are reported as skipped while disk errors still abort the transfer.
- **Accessibility, RTL and translations**: completed missing translations of the home tagline and editor labels in all 10 locales, ignored IME composition in shortcut handlers across dialogs/editors/filters, added missing `aria-expanded` states, roving tab focus with RTL arrow-key navigation in Server Stats, and mirrored remaining RTL icon/spacing details.
- **FTPS data connection certificate validation**: added a real-server regression test using separate valid and mismatched data-connection certificates, alongside the existing unit test.
- **Server stats tabs and Windows/UI tests**: duplicate DOM ids in multiple open Server Stats popovers are now unique per pane; the Windows runner suite moved out of the Linux test glob and cleans up its remote folder before closing.

### Changed

- **Diff view defaults and discard flow**: diff views now start in **Unified** view with **Wrap** on (saved Split/no-wrap choices are kept). In **Git Changes**, the selected file's header has an always-visible **Discard changes** button with two-click confirmation, selected-row stage/discard actions stay visible, and the file list leaves room away from the scrollbar.
- **Windows runner and measurement**: the self-hosted Windows workflow resets the throwaway VM app data before each run and pins its UI test file; `measure-resources.ps1` has a bounded timeout that terminates the process tree.

### Added

- **Local terminal resource monitor**: the status bar now shows real CPU and RAM for all local terminals in the window, summing each terminal's child process tree on Linux, macOS and Windows (including already-reaped child CPU on Linux) and the Linux processes inside WSL distros on Windows. Clicking it lists every terminal with its CPU share, memory, process count and jumps to that pane.
- **Protocol lab coverage**: real-server Rust e2e tests and Docker services for RDP (FreeRDP shadow server with moving picture), VNC (x11vnc), S3 (MinIO, including pagination, multipart, 429/503 and optional 150k-object stress), WebDAV (rclone, including `Overwrite: F`/412 handling and encoded paths), and FTPS data-connection certificate tests.
- **UI e2e**: main flows for FTP, Telnet, S3, WebDAV, VNC and RDP added to the tauri-driver suite (19 steps total, full protocol lab in CI).
- **Memory and stability soak**: `benchmarks/resources/soak.mjs` measures app and WebKit process trees across repeated local, SSH, SFTP, VNC and RDP sessions with permanent growth, per-scenario/global retention, thread, fd and leftover-shell checks; `Nightly memory soak` workflow runs it nightly and on demand, and the release preflight requires a green recent run for the tagged commit whose report artifact proves all five scenarios ran full cycles (at least 5) and passed the global retention check.
- **Platform verification**: Windows self-hosted VM workflow with Edge WebDriver setup, resource measurement (`PrivateMemorySize64`/`WorkingSet64`) and runner setup scripts; Linux `.deb`/AppImage/RPM startup smoke scripts; macOS `.app` startup smoke test in the release workflow; `docs/PLATFORM_TESTING.md` with manual checklists, protocol lab usage and the release gate.

## [0.9.32]

### Fixed

- **Terminal clipboard on Linux (Wayland/X11)**: pasting and copying in the terminal, as well as pasting screenshots into SSH sessions, now fall back to native OS clipboard helpers (`wl-paste`/`wl-copy`/`xclip`/`xsel`) when WebKitGTK denies Web Clipboard API access. Missing Linux clipboard helpers are reported instead of silently returning empty text.
- **Settings import and security**: importing settings from JSON or a vault backup now opens a preview showing old and new values, requires explicit confirmation for sensitive changes, never overwrites machine-specific or security preferences silently, rejects invalid files, and accepts valid cross-platform exports. Importing a vault backup without embedded settings no longer shows an error.
- **Settings persistence and multi-window sync**: failed saves and corrupt settings files are surfaced in the Settings footer with a one-click **Retry save** recovery action (backing up the corrupt record first). Fixed a Svelte 5 proxy-aliasing bug that could drop subsequent in-place edits to shortcuts or highlight rules after a reset or remote merge, and serialized cross-window writes so concurrent changes rebase cleanly.
- **Settings reset**: resetting all settings or the General category also disables native autostart (with rollback on save failure) and still completes when the autostart plugin is unavailable or stored settings are corrupt.
- **Open sessions and platform behavior**:
  - Screen capture protection now applies to open RDP secondary monitor windows and is skipped on Linux where it is unsupported.
  - Turning off SSH auto-reconnect cancels pending backoff timers and in-flight automatic reconnect attempts immediately.
  - Changing the default Windows shell no longer alters already-open terminals.
  - Turning off terminal WebGL immediately refreshes the DOM viewport.
  - Linux system tray availability is checked dynamically over D-Bus without redundant checks on Settings close.
  - Windows X11 display validation rejects Unix socket paths, and **Test X11 display** tests the typed address instead of being overridden by `$DISPLAY`.
  - `Ctrl+F5` and other function-key shortcuts work outside the terminal, and macOS displays native `⌘C/⌘V/⌘F`, `⌃Tab`/`⌃⇧Tab`, `⌘Click`, and `⌘Wheel` bindings (with `⌘+Wheel` zoom and left/right Option-as-Meta support).
- **RDP memory retention**: returning RDP frame memory to the OS after a session closes reduces idle memory usage.

### Changed

- **Settings UI/UX**:
  - **Modified settings only** now shows each setting's current and default value inline and supports per-setting and per-category reset.
  - Settings search now highlights and focuses editable/fixed shortcuts and Trusted Host Keys, and pressing `Enter` focuses the matched control.
  - Recording a conflicting editable shortcut offers a one-click **Replace** action to move the binding.
  - Added localized display session information, apply-timing hints for terminal WebGL and screen-reader mode, improved short-viewport layout so the save status bar is never clipped, and updated all 10 locales.

## [0.9.31]

### Fixed

- **Terminal tabs** reuse up to nine WebGL contexts across tab switches. Locking the vault releases them.
- **External editor** keeps the local copy of a file named `.xaxa-unsaved` separate from its recovery marker.
- **Replacing files no longer loses the old one**: replacing a file by move, paste or drop does not delete the old file first, and a folder move on FTP keeps the source when the destination is blocked. Resumed FTP uploads no longer append to the old file, WebDAV reports partial failures and its folder URLs end in `/`, and an S3 text edit keeps the content type and metadata.
- **Vault**: a vault written by a newer version is no longer replaced by an older `.bak`. A missing vault folder (for example an unmounted drive) is reported instead of offering to create a new vault, and switching to a folder that already has another vault asks first. Snippets merge across windows and devices, and undoing a group rename restores the group's defaults. Resetting the vault now also clears the transfer log and saved workspaces.
- **External editor and transfers**: changes that were not uploaded yet survive a lost connection. Downloading a path from the terminal asks before overwriting a file. Uploads of read-only files and uploads over several channels can be paused and resumed. **Compress** and **Extract** on the server may take up to an hour and leave no partial archive, and saving another user's file keeps its group when the server allows it.
- **Updates on Windows**: installing an update first saves scrollback, the session and pending deletes.
- **Reconnecting SSH**: reconnecting a live session keeps its saved tunnels and resumes uploads. Closing the tab that was reconnecting no longer leaves other tabs on that connection offline, and a remote desktop tab stays open when reconnecting after **Disconnect** fails.
- **Git**: **Stage all** and **Commit all** no longer fail because of a nested repository or worktree, or on Windows with hundreds of files, and **Commit all** never commits part of a truncated list. A failed push or pull says why, and long transfers get 15 minutes. Removing a worktree whose folder is briefly locked finishes or shows the real error, a new file that was staged and then deleted can be discarded, and worktree names stay readable in the sidebar. Separating shared tabs gives each project one tab.
- **Remote desktop**: fixed a possible crash when a FreeRDP desktop is resized during a repaint or recording. The RDP clipboard handles non-ASCII text (Windows) and line breaks (Linux and macOS), and syncs from secondary monitor windows. Silent RDP servers now time out, exported `.rdp` files keep gateway, security and device settings, locking mutes FreeRDP audio, and turning on view only asks before it reconnects a session with shared printers or smart cards.
- **Settings import**: importing settings can no longer turn off the remote desktop idle lock or the multi-line paste question.
- **Connections**: quick connect ignores a password typed into an address, and group logins and KeepAlive 0 apply to jump host prompts, links and connection checks. Very fast Telnet output no longer floods the terminal, `known_hosts` files that are not UTF-8 are read and an unreadable one warns, and local terminals no longer inherit the AppImage GTK environment. On macOS, tools from Homebrew are found for ProxyCommand, external editors and recording.
- **Windows startup log**: it no longer contains launch arguments, and old entries are removed.
- **File manager**: refreshing no longer cancels a navigation, and bookmarks stay in sync between tabs.
- **Large queues**: queueing thousands of files no longer freezes the window.
- **Dialogs and shortcuts**: the group list no longer closes when it scrolls. `Ctrl+S` in the identity dialog no longer saves and closes the session, and editing after the unsaved changes warning asks again. In the command palette, `Enter` on a full IP address no longer opens a saved session with a similar address. Compose lists one target per line, settings search finds every label, resetting a shortcut creates no duplicate, and `Alt+1`–`Alt+9` can no longer be reassigned.
- **Theme switching freeze**: light/dark now switches in a single frame. The old fade animated every element at once, so nested text colors kept restarting their transition, which froze the window and left parts of it in the old colors for a moment.
- **Projects sidebar actions**: hovering or focusing a project no longer covers its branch and changes badge with the `+` and `…` buttons, so a short branch can be clicked again. The branch uses the free space of the row and is the first to shorten when there is none, before the project name.
- **Clear in Recent** removes only the entries it shows; open and pinned projects keep theirs.
- **Projects sidebar readability**: secondary text on the selected row meets 4.5:1 contrast in both themes, and the × buttons are labelled "Close" instead of "Cancel".
- **File names** that decode to the same path remain visible but cannot be used for file operations.
- **Snippets** keep an open draft when another window deletes the original. Save again to create a new snippet.

### Changed

- **Test coverage** now exercises the vault’s own encryption and atomic writes and the file manager’s sorting and filtering on 10,000 entries.
- **Projects sidebar targets**: the branch and the changes badge have a taller click area and the branch tooltip says what a click does; the line counts of an agent review open the review too.

## [0.9.30]

### Changed

- **Cleaner Projects sidebar**: flattened the 4-level project tree into a 2-level layout by removing horizontal `<hr>` dividers, moving branch and git changes inline on the project header (hover reveals `+` and `...` actions), collapsing single plain-terminal projects into one row, compacting idle and message-less done agent rows with right-aligned timestamps, hiding zero-count status filter chips, making the **Recent** section collapsible, and making the shell-integration hint contextual and dismissible. Added **Collapse all** / **Expand all** to the project context menu.

### Security & Hardening

- **RDP secret zeroization**: `RdpInput::TypeText` and its 128-character chunks now stay wrapped in `Zeroizing<String>`, and `rdp_native_launch` saves or drops credentials immediately after the startup check instead of holding them in RAM for the external FreeRDP process lifetime.
- **Desktop recording & save paths**: `rdp_record_start`, `desktop_record_open`, and `desktop_save_bytes` reject Windows UNC paths; `desktop_save_bytes` also requires an absolute path and caps payload size at 32 MiB.

### Fixed

- **Vault sync data loss**: `Vault::sync_from_disk` now writes divergent merged changes back to disk (while fast-forward syncs still avoid writing back), preventing local edits from being lost on lock or exit.
- **Vault password change**: a corrupt or wrong-vault `scrollback.xaxa` no longer blocks `vault_change_password`; `sync::stamp_changes` uses saturating addition to avoid `u64` overflow.
- **Serial ZMODEM**: serial terminals now register a `TermFlow` entry and route logging through `Output::log`, fixing ZMODEM transfers on serial ports and adding backpressure.
- **SSH / SFTP**: bounded `channel_open_session`, `exec`, `eof`, and `close` with timeouts in `run_ssh_exec` and `sftp_write_text_sudo`; fixed a lost-wakeup race in `ForwardState::lookup_remote_wait`; normalized Windows relative symlinks in `fs_copy`.
- **Tab & window lifecycle**: fixed error-path terminal freeze and closed-tab race in `movePaneToTab`, timeout/handoff race in `moveTabToWindow` / `onClaim`, S3/WebDAV connection cleanup in `closeTabWindow`, and `releaseConn` awaiting transfer cleanup before `sshDisconnect`.
- **Terminal & editor**: added `Worker.onerror` handling in `keywordHighlight` (preventing permanent regex deadlocks), guarded `TerminalPane` font-load callbacks after unmount, fixed chunk-split ANSI stripping and trailing prompt preservation in `ExpectRunner`, fixed `DiffView` scroll-sync snap-back and Split+Wrap RTL header alignment, fixed stale `remoteEntries` when switching `FileManager` from single to dual layout, clamped `TextEditor` search `matchIndex` after edits, and guarded `DesktopTab` `applyMultiMonitor` against unmount.
- **Local shells & external editing**: serialized concurrent `zsh` `ZDOTDIR` wrapper initialization, dropped `EditState::edits` before spawning editors, and offloaded blocking editor/cleanup work off Tokio async workers.

### Performance

- **SFTP multi-channel downloads & lazy small-file spawning**: concurrent large SFTP downloads now use up to 4 SFTP channels (~4× throughput at 20–50 ms RTT), and small-file folder transfers spawn tasks lazily (83× less peak RSS on 50k files).
- **WebDAV streaming chunk uploads**: `chunk_upload` streams in 256 KiB pieces with per-piece rate limiting instead of double-buffering 20 MiB (~43× less peak RSS, ~2× throughput), and `parse_propfind_xml` eliminates per-tag `String` allocations.
- **Editor, VNC, Git, Vault & Regex**: fixed `highlightLines` cache thrashing above 20k lines (5× faster edits on 30k-line files), hoisted row/column branches out of `vnc_codec::ungradient`, switched `GitWatcher` to `MissedTickBehavior::Delay`, eliminated duplicate `git_head` IPC calls for repo subdirectories, upgraded `sync_merge` from O(N²) to O(N), cancelled stale queued regex jobs on pane resize/reset (32× faster drain), and reduced drag-out completion recheck delay from 1 s to 50 ms with immediate rename wakeups.

## [0.9.29]

### Changed

- **Projects as one tab**: local terminals in project space collapse into a single **Projects** tab with a count badge and a dot for blocked agents. Terminals opened from the Projects sidebar go there; **New tab in this folder** and dropping on the tab bar still make a normal tab. The tab menu has **Move to Projects tab**, and a single-pane project terminal can move to its own tab from its header, the row menu or by dragging it to the tab bar. Ctrl+Tab, `Alt+1`–`Alt+9` and tab moves use the merged tab strip, closing the Projects tab hides it without closing its terminals, and project placement is saved and restored with the session.
- **Project terminal headers**: terminals in project space always show a header with the project name and agent state; multi-pane project tabs get a **Show only / Restore** button, and sidebar rows show a selected-row accent and per-project numbering.
- **Closing with a running agent always asks**: closing a tab or pane, or quitting, confirms when an agent is running (agents in other windows count too), even with close confirmation turned off. Bulk close asks once.
- **Toasts close on their own**: success toasts close after 3 s, info after 4 s and errors after 8 s; toasts with an action stay until dismissed. Lost connections also show a toast.
- **Screenshot redaction is opaque**: the annotator's **Blur** tool is now **Redact** and covers the area with a solid box, because pixelation can be reversed for text.
- **Imported vault files are trusted less**: importing an exported vault now also drops ProxyCommand, expect rules, the RDP start program, shared folders, printer, microphone and smart card redirection, like it already did for startup commands and tunnels. Sync between your own devices keeps them.
- **Scrollback setting**: lowering **Scrollback lines** applies when you leave the field, so typing `50000` no longer trims every open terminal to 1000 lines on the way.

### Removed

- **Agent Cockpit and Live Peek**: the Cockpit drawer, its status bar button and palette action, the `Space` peek and the **Peek output** menu item are gone. Agent states stay on tabs, in the status bar, in Projects and on `Ctrl+Shift+A`.

### Security & Hardening

- **ProxyCommand tokens**: a host or user starting with `-` is refused in `%h` / `%r`, so it cannot pass as an option to the proxy program (OpenSSH does the same).
- **Copy SSH command**: user names and jump hosts with shell characters are quoted, and a destination starting with `-` can no longer pass as an `ssh` option in the copied command.
- **`.rdp` export**: line breaks and control characters in profile fields can no longer add lines to an exported `.rdp` file.
- **Remote desktop limits**: RDP and FreeRDP desktop rectangles, images and cursors outside the framebuffer are rejected, the decode queue is bounded, FreeRDP clipboard text is capped at 8 MB like the built-in engine, RDP mouse wheel bursts are capped, and the VNC server clipboard is not requested while clipboard receive is off.
- **S3 and WebDAV**: listings and error bodies are read with a 64 MiB cap, and metadata requests (list, stat, delete, move, text read and write, connect test) time out after 60 s when a server stops answering; long transfers keep their own watchdogs.
- **Vault state after lock or reset**: clipboard history and history loads that finish after the vault locked or was reset are dropped, and resetting the vault clears the saved session.

### Fixed

- **Restart after update** now saves scrollback, history, the session and pending deletes first, like quitting.
- **Session restore**: a profile list that failed to load at unlock no longer skips restoring tabs (Retry restores them), a failing scrollback write no longer blocks quitting, a settings change made just before locking reaches history, a lock in the middle of restoring the transfer queue no longer queues transfers twice, history events are no longer written twice when another window locks the vault, and a deleted working directory is no longer saved as a pane's folder.
- **File manager never overwrites a file it did not list**: **New file**, **Compress**, paste-copy into the same folder and remote rename check a fresh listing first, so a file created meanwhile (for example from a terminal) is not emptied or replaced. New local files get the normal permissions instead of `0600`.
- **External editing after a disconnect** shows a warning that saves no longer upload, instead of silently removing the entry.
- **Transfers**: cancelling a requeued transfer removes its partial file, transfers on a dead connection stay queued and run after reconnecting, protocols that cannot resume restart from zero, and progress, speed and ETA no longer go past 100% or negative. A dropped SFTP transfer frees its id.
- **FTP**: refused extra connections no longer shrink the pool to zero and hang, and a download session cancelled mid-command is discarded instead of reused.
- **SSH key copy** works on servers whose login shell is fish.
- **zsh with `ZDOTDIR`**: local zsh terminals load `.zshrc` and `.zprofile` from a `ZDOTDIR` set in `~/.zshenv`.
- **Git**: ahead / behind and change counts refresh after commit, fetch, pull, push and checkout; a window no longer re-watches repositories it stopped showing; **Copy path** in the Changes dialog confirms with the right message; conflicts are part of the changes badge's accessible label.
- **Projects**: starting Claude Code or Codex on a closed project uses a shell matching its path (Windows or WSL), and collapsed project counts use proper plurals.
- **Remote desktop**: a hung clipboard tool (`wl-paste`, `xclip`, `xsel`) is stopped after 3 s instead of blocking a thread, large clipboard text no longer stalls, a FreeRDP connection refused for an invalid password closes its jump tunnel, the WebSocket listener no longer spins on accept errors, monitor windows release the pointer on close, Brazilian ABNT2 and Japanese JIS keys reach the remote desktop, and saving an annotated screenshot before the image loaded no longer saves an empty image.
- **Terminal**: the bell flash and failed WebGL addons are cleaned up, shell integration marks no longer leak, and terminals re-fit when their tab becomes active.
- **Toasts** pause independently on hover and keyboard focus.
- **SSH config import** ignores results that arrive after the dialog closed.
- **Vault**: remembering the vault key no longer holds the vault lock while the OS keyring prompts.

### Performance

- **Transfers**: the queue uses maps and sets instead of repeated list scans.
- **Git**: change events only re-read repositories the window shows.
- **RDP cursors**: rendered cursors are cached and one canvas is reused.

## [0.9.28]

### Added

- **Vault sync across devices**: a vault in a synced folder (Syncthing, Nextcloud, iCloud, OneDrive) now carries edits and deletions between devices, not only additions. Each profile, identity, snippet, group default, host key, certificate pin and trash entry gets its own change stamp and the latest change wins; deletions are kept as tombstones for 90 days. Older versions still open the file, and imports and exports never carry sync metadata.
- **Readable git diff review**: the Changes dialog lists files filename-first with the folder on a second line, shows the selected file's full path with a copy button, and adds persisted **Unified / Split** and **Wrap** diff modes.
- **Prunable worktrees**: a worktree whose folder is gone shows **Folder not found** in the worktree list, can no longer be opened into a home-folder terminal, and is pruned with the trash button.
- **Agents in other windows**: the status bar agent list shows a "+N in other windows" line, and the waiting / done / error counters jump to another window when this one has none.

### Changed

- **Git sync and commit refuse repo-configured programs**: Commit, Fetch, Pull and Push in the UI now stop with an error when the repository's own config (not your global or system config) sets `core.sshCommand`, `core.gitProxy`, `core.askPass`, credential helpers, `remote.*.uploadpack` / `receivepack` or signing programs. Use git in the terminal for such repositories. Pull uses `--no-rebase`, and fetch, pull and push skip submodule recursion.
- **Pinned tabs survive bulk close and restarts**: **Close others**, **Close to the right** and **Close all** leave pinned tabs open (bulk items that would close nothing are hidden), and pinned tabs are restored pinned with the session and workspaces. Closing a tab window still closes all of its tabs.
- **Narrow windows**: the terminal toolbar wraps onto a second row instead of being cut off; in a very narrow tab bar **Multi-exec** shows only its icon and the **Port forwarding** button hides (it stays on Home and in the command palette).
- **Agent status per window**: Projects status chips count only this window's agents, the Cockpit refreshes elapsed times every second while an agent is working, and the Projects "Waiting for you" time uses the same short timer as the agent rows.

### Security & Hardening

- **Git command execution guards**: besides refusing repo-set programs, sync sets `GIT_ALLOW_PROTOCOL` (blocking `ext::` and remote helpers), pushes to a local repository use a receive-pack with hooks, `core.alternateRefsCommand` and `updateInstead` disabled, and pushes mixing local and network URLs are refused.
- **Vault import trust**: imported profiles in a group with local defaults no longer inherit that group's login, identity or jump host, and imported `known_hosts` lines, plain or hashed, are checked against `~/.ssh/known_hosts` (failing closed when it cannot be read) so a hashed line can no longer bypass it.
- **Native FreeRDP certificate verification**: sessions launched in a native FreeRDP window probe the server certificate (also through a jump host) with the embedded client's trust model and show the same trust prompt; `/cert:tofu` is no longer used, and the jump tunnel serves one connection at a time.
- **VNC memory limits**: pixel and CopyRect rectangles outside the framebuffer are rejected, and decoded frames are paced into the WebView with a burst and rate budget that applies TCP backpressure to the server.
- **Sudo save password leak**: **Save with sudo** could write the password into the file when the remote `/bin/sh` is bash (Fedora, RHEL, Arch). Saves now stage content in a private temp file and check its size first, try `sudo -n` before asking, verify the password once and never feed the password or content to the wrong reader.
- **Stored secrets go only where they belong**: an RDP stored password is typed only into a session connected to its profile's host and port; SSH agent-forwarding sign requests and host warnings are answered only by the window owning the connection; agent review notes go only to a pane whose agent is active (never to the shell after it exits) with shell-active characters neutralized.
- **SSH robustness**: a hung SSH agent now times out during authentication, and the shell output queue is capped (oldest output dropped, session log unchanged).
- **Secret buffer hygiene**: vault sync entries are serialized into pre-sized buffers so no reallocated copies of passwords or keys are freed un-zeroed.

### Fixed

- **S3 / WebDAV paths**: object and folder names with leading or trailing spaces keep their real keys, empty-segment prefixes like `a//` no longer show as phantom folders, and renaming file `a` never moves folder `a/`.
- **SCP transfers**: cancel and pause are honored while sending and waiting, the channel is always closed (including on errors and cancel), uploads send exactly the announced size and fail if the file shrank, and file names with control characters are rejected.
- **FTP**: text saves go through a temp file renamed over the target (keeping its mode where the server allows), and `LIST` parsing anchors on the date so names survive listings without a group column.
- **ZMODEM**: downloads work on FAT / exFAT (no hard links) and honor the umask, still without replacing existing files.
- **Git Changes dialog**: a `git rm --cached` file is listed once; blobs are compared as stored with CRLF read as LF only under `core.autocrlf`; unstage and discard handle renames (refusing to overwrite a new file at the old path); push goes to the only remote like git does; conflicted files are skipped by **Stage all** and **Commit all** with the reason shown; checkout and branch listing are unambiguous; a failed checkout resets the branch picker; worktree removal stops when the worktree is dirty; the dialog reloads on repository changes; stage, unstage and discard time out instead of hanging.
- **Vault**: legacy `profiles.json` migration keeps jump links and keeps the old file when anything was skipped, and moving the vault to a custom folder removes the copy and backup left in the default folder.
- **Tabs, panes and windows**: focus moves to the newly focused pane, vertical pane navigation stays in its grid column, tabs whose shell is still starting are not moved (failed SSH tabs can be), closing a tab window spares tabs handed to another window, workspaces saved in another window are picked up, session restore applies a FreeRDP entry's state only to its own tab, and RTL tab titles truncate at their end.
- **Agents and Projects**: Cockpit keeps the filter chips and selection while rows re-sort and shows "No agents in this state" for an empty filter; clearing a done / error status no longer brings it back; a queued pane command is cancelled when its folder cannot be entered; recent projects, recipes, filter keyboard navigation and macOS case-insensitive project keys behave correctly; a rejected OSC 7 path marks the pane's folder as unsure.
- **Serial, Telnet and RDP import**: turning off serial auto-reopen mid-retry shows the ended session, RFC 2217 servers that apply a different baud rate are accepted, and `.rdp` files saved by mstsc (UTF-16LE) import.
- **History and editor**: undoing a group move also takes back the group defaults copied into the profile, and the sudo password field is focused when a save is denied.

## [0.9.27]

### Added

- **Tab pinning & faster tab navigation**: pin and unpin tabs from the tab menu (pinned tabs stay anchored at the front and protected from bulk close), reopen the last closed terminal directly from the tab menu, and jump to the first or last tab with `Home` and `End`.
- **File manager inspection tools**: calculate recursive folder sizes (skipping symlinks, with safe scan caps) and preview batch renames directly in the file pane.
- **Local shell stats & SSH response time**: show combined CPU share and RSS memory for local shells in the status bar on Linux, Windows and macOS, and display SSH server-stats response latency in the server status popover.
- **Layout Picker auto-focus**: opening the layout picker now automatically focuses the currently active pane layout for immediate keyboard navigation.

### Performance

- **~69% lower JS memory on large folders**: switched file-manager entry lists to `$state.raw` and reduced redundant reads on large file previews.
- **Lazy-loaded views & refined chunking**: `FileManager`, `DesktopTab`, `ProfileDialog` and `SettingsDialog` now load on demand with dedicated Vite chunks and an automated CI bundle-budget gate.
- **Deduplicated stats polling**: prevented overlapping/duplicate server-stats requests in `ServerStats`.

### Security & Hardening

- **S3 / WebDAV parser hardening**: fixed a UTF-8 char-boundary panic on malformed `<LastModified>` timestamps, guarded HTTP date parsing against integer overflow and negative times, and rejected percent-encoded `..`, backslash and control-character traversal names in WebDAV `PROPFIND` listings.
- **Atomic file write permissions**: `write_atomic` now creates staging temp files with owner-only `0600` permissions on Unix before writing bytes, eliminating the brief `0644` window when editing sensitive files.
- **Clipboard & Vault hygiene**: `looksSecret` now detects PuTTY PPK (`PuTTY-User-Key-File-`) and PGP private key blocks; pending TOTP clipboard auto-clears flush before Vault Lock instead of being blocked by the lock guard; `clips.entries` is capped under sustained write failures; and `vault_reset` no longer aborts frontend state cleanup on Linux hosts without a Secret Service daemon.
- **Prototype-pollution & parser guards**: guarded `Object.hasOwn` lookups in quick-connect URI parsing (`parseQuickConnectUri`), VNC keysym lookup (`keyEventToKeysym`), and RDP scancode/layout lookups (`codeToRdpScancode`, `guessRdpKeyboardLayout`); guarded `rdpWheelEvents` against `Infinity`/`NaN` infinite loops.

### Fixed

- **Terminal & backend**: retried `EINTR` PTY reads in `local.rs`, prevented concurrent `term.attach` from recreating a removed flow entry, fixed multi-line paste and stale-session clipboard/image upload races, and ensured adopted panes clean up cleanly if closed before xterm finishes mounting.
- **Agent Review & OSC 7501**: kept in-flight `agentReview` redirects alive when moving a pane between tabs while the source pane unmounts, and rejected malformed OSC 7501 `id=`/`state=` pairs instead of silently retargeting the root record.
- **RDP/VNC, Multi-window & Transfers**: restricted desktop audio unlock to RDP sessions and fixed post-close cleanup; fixed multi-window close races that could close the wrong tab; reset `RemoteFind` state on close; fixed global batch transfer progress after idle periods and remote-copy destination history across reconnects.
- **UI/UX, A11y & Locales**: fixed tab overflow `aria-expanded`, inline tab rename IME `isComposing` handling, RTL submenu positioning, Command Palette confirmation focus/`aria-live`, `sshconfig::glob` matching literal `*`, `known_hosts` leading-comma line removal, unbracketed IPv6 targets in `fileTarget`, trailing quotes after `:line:col` in `extractRemotePath`, and verified all 10 locales.

## [0.9.26]

### Git workflow & real-time sync

- **Interactive Changes dialog**: switch branches, **Fetch / Pull / Push**, filter changed files, view per-file `+N −M` and staged indicators, **Stage / Unstage / Stage all / Unstage all**, **Discard changes** (with two-click confirmation), and quick-commit directly from the Changes dialog. Conflicts disable quick-commit until resolved.
- **Zero-subprocess `.git` metadata watcher**: watches `.git/HEAD`, `index`, merge/rebase/cherry-pick/revert markers, `packed-refs` and the active branch ref per window so branch switches, commits and stage changes update immediately even while unfocused. Git subprocess concurrency is also capped process-wide (`MAX_CONCURRENT_GIT = 6`).
- **Richer Worktree dialog**: attach an existing non-checked-out branch or create a new branch (including relative bases like `HEAD~1`), launch **Antigravity**, **Gemini CLI**, **Claude Code**, **Codex** or a **Custom** command in the new worktree, click existing worktrees to open them, and optionally **Also delete local branch** when removing a worktree (with Windows handle-release retries and cross-window warnings).
- **In-progress git state & conflict badges**: project headers show active `merging`, `rebasing`, `cherry-picking` or `reverting` pills and conflict counts (`!N`), and worktrees created from inside another linked worktree stay siblings under `<main-repo>-worktrees`.

### Projects & Agents UX

- **Two-line project headers**: project names get full width on line 1 (with overlay hover `+` / `⋯` actions), while the clickable branch, ahead/behind counts, git state, uncommitted changes badge, concurrent-agent warning (`2×`) and port chips sit on line 2 and wrap cleanly on narrow sidebars without clipping.
- **Cleaner agent rows & status controls**: redundant default shell tab labels (`Tab: Ubuntu-24.04`) are hidden unless the tab was renamed; product names are formatted for **Antigravity**, **Gemini CLI**, **Aider**, **OpenCode**, **Cursor Agent**, **Amp** and **Goose**; **Done** is added to status filter chips with live counts, **Clear filter** and **Clear recent** actions, keyboard navigation (`ArrowDown` / `Enter` / `Escape`) from the filter box, hover **Peek** button and **Peek output** menu item, **Dismiss** (`×`) on Review badges, and **Clear status** in the row menu and Agent Cockpit.
- **Inline Peek quick reply & Cockpit upgrades**: send short replies straight from the Live Peek popover without switching tabs; Agent Cockpit adds status filter pills, clickable per-agent Review diff buttons (`d` shortcut), unread/muted indicators, cross-window agent counts and focus-aware elapsed tickers.
- **Deduplicated status bar icons**: removed the duplicate Agent Cockpit button from the Projects filter row, leaving a single Cockpit icon (`activity`) alongside distinct **Notifications** (`bell`) and **History** (`clock`) icons in the status bar.

### Shell integration & Agent Review reliability

- **Automatic zsh & PowerShell folder reporting**: `zsh` (via an owner-only `ZDOTDIR` wrapper safe under `ksh_arrays`) and Windows `pwsh` / PowerShell (preserving `$?` for Starship/Oh My Posh) now report folders and prompt marks (`OSC 133;A`) out of the box without touching user rc files. Linux local terminals also fall back to `/proc/<pid>/cwd` when a shell does not emit OSC 7, and `BASH_OSC7` / `BASH_TITLE` are safe under `set -u` even with `HOSTNAME` unset.
- **Accurate task-scoped Agent Review**: review dialogs now show only the agent's own changed files against its starting commit; baselines survive `working → blocked → working` approval loops, wait for in-flight baseline snapshots, migrate when panes move between tabs, handle the first commit in an unborn repository, and use file content fingerprints to catch zero-net edits, binary changes, reverts and edits to existing untracked files.
- **Accurate OSC 7501 status**: root `done` reports take precedence over long-running background child shells (such as dev servers left running by Claude Code) while child `blocked`/`error` prompts still surface immediately; record `title` falls back into the status subtitle and URL-safe / unpadded base64 payloads are supported.

### Fixed

- Collapsed project headers now animate their working dot and keep agent counts (including `done` and `error`) untruncated.
- Vault Lock pauses git and port polling without wiping cached git roots; transient git errors preserve the last known changes badge, and in-flight refreshes invalidated by focus or git actions re-run immediately on completion.
- Fixed duplicate-path crashes when a file was `git rm --cached` against a base commit, case-sensitive WSL distro mismatches in ancestor/shell lookups, `WSLENV` `/p`/`/w` flag conflicts, `local_listening_ports` polling on non-Linux hosts, tab-window close races when moving the last tab out, and literal `{count} connections` in the Command Palette.
- Hardened git commands with `--literal-pathspecs`, `.git` path rejection, symlink-safe untracked discard verification, repo-local hook/filter guards on `git_sync`, and strict `refs/...` validation in the metadata watcher.

## [0.9.25]

### Projects: opening folders

- **Open folder…** is always one click away: an icon next to the Agent Cockpit button in the Projects filter row, **Open folder as project…** in the command palette, or drop folders from the file manager onto the Projects view. The command palette also lists recent projects.
- **WSL folders open in their distro**: a folder under `\\wsl.localhost\<distro>`, `\\wsl$\<distro>` or a drive letter mapped to them, picked or dropped, opens in that distro's shell at its Linux path instead of silently falling back to the home folder. With a WSL default shell, a folder on a fixed Windows drive opens under `/mnt/<drive>`; one on a network or removable drive, which WSL does not mount, opens in a Windows shell. An undetected distro shows an error instead of opening.
- A terminal whose folder can't be opened still starts in the home folder and now says so in a toast. A shell that fails to start for another reason shows its error and does not mark the folder as missing.
- **Enable folder reporting** for local bash, zsh, fish and WSL terminals whose folder is unknown (zsh, fish before 4.0): from the row's menu or the hint below the list, it types the folder-reporting hook into that terminal on request only, never into a running agent.

### Projects: actions and overview

- **Terminal header**: a local terminal in a known folder shows its project name and git branch; the shell name moves to the tooltip.
- **Project menu**: starts with **New terminal in …** (same as the **+** button) and adds **Copy path**, **Show in file manager** (WSL folders open through `\\wsl.localhost`), **Next waiting agent in project** and **Close project terminals**. `Ctrl+Enter` (`Cmd+Enter` on macOS) on a project row opens a new terminal in it.
- **Move to project ▸** in a terminal row's menu: the keyboard equivalent of dragging the terminal onto another project.
- Collapsed project headers count their agents (`2 working · 1 waiting`); a narrow sidebar leaves the counts to screen readers.
- Projects open only in another window are listed as rows marked "in another window"; a click focuses that window.
- A pinned or recent project whose folder no longer exists is marked "Folder not found" (per WSL distro) with a button to unpin it or remove it from recent; the mark clears once the folder opens again.
- Groups with the same name (two `Ubuntu` tabs) show their tab's position.
- Closed pinned and recent project rows are no longer dimmed as a whole; only the name is muted, for better contrast.

### Changed

- `Alt+1`–`Alt+9` no longer jump to pinned projects while a terminal has focus: like other Alt+key combinations they go to the shell (readline digit arguments, tmux) unless bound to an action in Settings. Outside the terminal they still jump (the pinned project tooltips say so), and a pinned project open only in another window brings that window forward instead of opening a second terminal.
- The Projects view reads uncommitted changes every 20 s instead of every 5 s (branch and ahead/behind still every 5 s), plus right after a prompt, when an agent stops working and when the window gains focus. The filter-driver probe is cached per repository until its config changes. This cuts the git processes started per repository, which are notably expensive on WSL.

### Fixed

- Pinned projects, recent projects, project recipes and project colors stay in sync across tab windows; a change made in one window no longer drops an entry added in another.
- A project closed and reopened in the same session moves to the top of **Recent** again.
- Recent projects no longer get a duplicate entry for a folder opened in the default WSL shell; existing duplicates are merged on start, also when no default shell is chosen and the first detected shell is WSL.

## [0.9.24]

### Projects as workspaces

- Clicking a session row in **Projects** focuses that terminal zoomed in its project tab; clicking the project header shows all of the project's terminals side by side.
- Every project header has a hover/focus **+** button to open a new terminal in that project's workspace, plus **Start Claude Code** and **Start Codex** in the project menu.
- Live drag-and-drop moves running local terminals between panes, project headers and the tab bar without closing the shell or interrupting running AI agents. Tabs containing terminals from multiple projects show a **Separate** action to split them cleanly into their own project tabs.
- Project identity is used everywhere: local project tabs, desktop notifications, notification history, waiting rows and the status bar agent list show the project name instead of the raw shell name. Projects can also be assigned a persisted color label.
- **Pinned and recent projects**: pin projects with `Alt+1`–`Alt+9` quick-jump shortcuts; closed pinned and recent projects stay as dimmed rows for one-click reopen, and the empty Projects view offers **Open folder…** alongside recent projects.
- **Project recipes**: save a project's pane layout and optional startup commands and restore them in one click. Restoring any recipe with startup commands always lists the exact commands and asks for confirmation before running them.
- **Command palette `project:` actions**: jump to projects, open a terminal, start Claude Code or Codex, view git changes, create a worktree or restore a recipe directly from `Ctrl+K` / `Ctrl+Shift+P`.
- **Local port badges** (Linux): listening localhost TCP ports owned by a project's terminal processes appear as clickable `:3000` chips that open `http://localhost:<port>` in the browser.

### Agent Cockpit, Peek & Notifications

- **Agent Cockpit**: a unified drawer listing every active agent across all projects with status, project and branch, elapsed time and changed lines, with full keyboard navigation (`j` / `k`, `ArrowUp` / `ArrowDown`, `Enter`, `Space`, `Escape`).
- **Live Peek**: press `Space` on any agent row in Projects or Agent Cockpit to preview the last 15 lines of its terminal output without switching tabs.
- **Status bar & notifications**:
  - The status bar agent list is now openable whenever any agent exists (running, waiting, done or error), the working indicator spins when animations are enabled, and a **Done** counter jumps to finished agents.
  - Background agents now send desktop notifications on **done** and **error** (toggleable in Settings, never including agent message text).
  - The in-memory notification history records every agent event (including foreground events) and tracks panes by ID so moved panes remain jumpable.
  - **Mute notifications** in Projects is now per-pane and persists across restarts.
  - Agent rows show an unread dot, live elapsed time, a reduced-motion-aware activity bar while running, and **Working / Waiting / Error** filter chips below the search box.
  - Clicking **"+N in other windows"** focuses and unminimizes the target XAXA tab window.
- **Resume Claude Code**: restored panes that previously ran Claude Code surface an inline **Resume** button and wait for shell prompt readiness (OSC 133;A or initial output with a fallback timeout) before sending `claude --continue`.

### Git insights, worktrees & agent review

- Project headers poll branch and upstream counts while Projects is open and focused (reflecting `git switch`, commits, pushes and fetches promptly), and display an uncommitted changes summary badge (`+N −M`).
- **Read-only diff review & send to agent**: capture an in-memory read-only baseline when an agent starts working, show its `+N −M` delta and a **Review** button when it finishes, and click any diff line to send a line-referenced note directly back to the agent's terminal.
- **One-step worktree agents**: create a git worktree with an auto-suggested `agent/task-N` branch, launch a plain terminal, Claude Code or Codex with an optional initial prompt, and view linked worktrees indented beneath their parent repository. Removing a worktree warns about open terminals inside it and offers **Close terminals and remove**.
- **Security**: all git inspection commands run with repository hooks, fsmonitor and clean/smudge filters disabled; review feedback sanitizes control characters from filenames and notes; `tab_window_focus` restricts focus requests strictly to XAXA's own windows.

### UI & polish

- External editor saves now refresh the remote file list immediately, and the local file panel refreshes when the window regains focus.
- **Import SSH config** and **Known Hosts** are now available in the Command Palette, and Home's "Try the palette" opens the palette directly instead of synthesizing `Ctrl+K`.
- Improved accessibility (`aria-expanded`, screen-reader announcements for empty search results, keyboard focus rings), `>= 11px` badge typography, responsive narrow-screen Settings tabs, and localized SFTP tab labels across all 10 languages.
- `zsh` and `pwsh` panes stay in the project folder they opened in (showing the shell integration hint once commands run) instead of moving to Other.

## [0.9.23]

### Agent status

- AI agents running in a terminal (Claude Code 2.1.295+, Codex, or any program that sends OSC 7501) show their state as a dot on the tab: working, waiting for you, done or error. Agents that are ready show in the Projects view. A tab with several panes shows the most urgent one. Commands that run for 10 s or more in shells with OSC 133 marks end as done or error too.
- Done and error stay until you type or paste into that pane, or the agent reports a new state; automatic terminal replies, mouse reports and scrolling do not clear them.
- The status bar counts waiting, working and failed agents. The waiting and error counters are buttons that jump to the next such agent; the waiting count includes agents in other windows.
- `Ctrl+Shift+A` goes to the next waiting agent and `Ctrl+Shift+Backspace` jumps back to where you were; pressing it again returns. Both can be rebound in Settings → Shortcuts and are also in the command palette. If the only waiting agents are in another window, a message says so.
- A desktop notification ("Claude Code is waiting for you · tab") arrives when an agent in the background starts waiting for approval or an answer. It never includes the agent's message or command text, is not repeated by a bell from the same tab, and can be turned off in Settings → Notifications ("Agent waiting for you"). Screen readers announce agents that start waiting.
- "Mute notifications" in a tab's Projects menu silences agent, bell and OSC 9 / OSC 777 notifications and the taskbar flash for that tab until the app restarts.
- The new "Animate status indicators" setting (Appearance, on by default) pulses waiting dots and spins working ones. It has no effect under the system's reduced motion setting.
- Running local, serial and Telnet tabs no longer show a green connected dot, so it cannot be mistaken for an agent that is done.

### Projects view

- The sidebar has a **Connections | Projects** switch. Projects groups open terminals by git repository, or by folder outside a repository, with the branch (or short commit when detached) and how many commits it is ahead ↑ or behind ↓ its upstream as of the last fetch. SSH, Telnet and serial tabs are listed under **Other**.
- A "Waiting for you" section at the top lists waiting agents; the Projects switch shows their count as a badge, including other windows. Each agent row shows its status, message and how long ago it finished.
- The project menu has **New tab in this folder**, which opens the same shell (including the WSL distribution) in the project folder, and Show / Mute for all of the project's tabs.
- Filter by tab, agent, project, branch or status; full keyboard navigation (arrow keys, Home / End, Shift+F10). The open view and collapsed projects are remembered. "Show projects" is in the command palette and can be given a shortcut.

### Working folder

- Local shells now report their folder without editing any startup files: bash, Git Bash and WSL through a prompt hook, Command Prompt through its prompt (only if you have not set `PROMPT`). zsh, fish and PowerShell are left unchanged. On Fedora and RHEL the window title set by `/etc/bashrc` keeps working.
- With tab restore on, local panes reopen in their last folder, including WSL panes. If the folder no longer exists, the shell opens in the home folder. Named workspaces keep the folders too. Folders of SSH sessions are never stored.
- Splitting a local pane opens the new pane in the same folder with the same shell.
- Restarting an ended local pane reopens it in its last folder, or in the home folder if that folder no longer exists.

### Security

- Folders reported by terminal output are treated as untrusted: network (UNC) paths, device paths, relative paths, `/net` and `/Network` automount folders are ignored, so a crafted report cannot make Windows connect to a remote share and send your credentials. The backend checks folders again before opening a shell in them.
- A folder report from a remote host (for example after running `ssh` in a local tab) is no longer taken as a local folder or restored. The Command Prompt style folder report is accepted only from native Windows shells.
- Ahead / behind counts are read without running repository hooks, fsmonitor or a network fetch, even in partial clones that configure their own commands.

### Import

- MobaXterm 25 and later: saved passwords are decrypted again with the master password. On Windows, passwords stored in the registry by an installed MobaXterm are used when a `.mxtsessions` or `MobaXterm.ini` file is picked.

## [0.9.22]

### Notifications

- Transfers that finish in the background no longer send one notification per file. A single notification arrives when the queue empties: the file name for one transfer, "N transfers completed" for more. Errors that come one after another are collected into one toast and one notification. History gets one entry per batch.
- Connection lost, command finished and bell notifications that arrive within a few seconds of each other are merged into one notification ("3 connections lost", "Command finished in 3 tabs", "Bell in 3 tabs").
- Connections that drop at the same time are listed in one error toast. A connection that reconnects is removed from the list. FTP, S3, WebDAV, RDP and VNC error toasts close once the connection is re-established.
- Dropped FTP, RDP and VNC connections now send a desktop notification too, like SSH. The X11 warning is shown once per profile while the app is open, not on every reconnect. Saved tunnels that fail to start are collected into one warning.
- The status bar, connections panel, command palette, notification settings and update warning no longer refer only to SSH; the update warning counts all open connections. SCP errors are shown as "SCP error" instead of "SFTP error".

### Terminal

- The new "Notify me" submenu in the tab menu notifies when new output arrives, when output stops for 30 s, or when the command finishes. The choices apply only to that session and are not saved. The end of a command is detected exactly in shells that support OSC 133, and by output stopping in others.
- A bell that rings more than 5 times within 2 s is muted until the tab has been quiet for 10 s. The new "Flash taskbar on bell" setting flashes the taskbar button while the window is in the background.
- The new "Follow the terminal folder automatically" option in SSH profiles types a one-line command into the shell after connecting that makes it report its folder (OSC 7), and the file panel follows that folder. bash, zsh and fish are supported; the command does not fail under `set -u`.

### File transfer

- Data loss fix: moving a folder over WebDAV could download the folder as a single file and then delete the folder on the server. Because S3 and WebDAV cannot transfer folders, folders are now skipped with one warning and "Upload folder" is hidden for these protocols.
- Data loss fix: if an FTP upload over an existing file is cancelled or fails, the file on the server is no longer deleted. On servers that store uploads under a temporary name, the original file is kept.
- Dropped FTP transfer sessions are retried automatically and resume where they left off. "Too many connections" replies are retried too. Downloaded files keep the server's modification time, so the "if newer" rule no longer downloads everything again.
- Over FTP, a download that receives less data than the listed size counts as failed, is retried and resumes where it left off; growing files (e.g. logs) are not affected. Folder downloads follow symbolic links instead of skipping them; links that form a loop or are broken are skipped and reported.
- Over FTP, downloads of known size can be paused and resumed even if the server does not support MDTM. For a file of unknown size, pausing is refused and the download continues; before, it looked paused but started over.
- S3 and WebDAV errors use the same descriptions as FTP/SFTP (access denied, not found, locked, server busy, no space). Transient errors and dropped connections are retried automatically. Downloads and uploads with no data flowing for 60 s are aborted and retried; for an upload whose body has been sent, the server's response is awaited for up to 10 minutes. Transfer speed limits now apply to S3 and WebDAV too.
- On WebDAV servers that report weak ETags (`W/"…"`), saving and overwriting uploads no longer fail with a conflict error every time.
- S3 and WebDAV transfers running when the connection drops are paused and start over after reconnecting. If the "Resume" rule is selected for these protocols, the app asks instead of silently overwriting.

### Transfer list

- The header has a "Cancel all" button with confirmation and, once the work is done, a "Clear finished" button. `Ctrl+A` on a row selects all listed transfers.
- The overall progress bar is visible while the list is open too, and the header shows an "x/N completed" counter. Known sizes of queued files count toward overall progress from the start.
- The list shows at most 300 rows; for the rest, a filter or search is suggested. When the transfer log is trimmed, old completed jobs are removed first and errors are kept.
- When a speed limit is saved, the status bar button pauses the limit until the app restarts. Saved values do not change.
- The number of concurrent transfers (1–10) can be set per server in profiles; FTP folder downloads respect this limit too. If left empty, the app setting is used.

### File manager

- Errors from bulk delete, move, copy and permission/owner changes are collected into one toast ("N of M items failed"). When more than one item is processed without problems, a short success message is shown.
- New conflict rules: "Overwrite if size differs" and "Overwrite if size differs or source is newer". A file whose size or date is unknown does not count as different or newer. Separate default rules can be chosen for downloads and uploads; the old setting is carried over to both.
- Closing the conflict prompt with `Esc` or X skips this item and all remaining conflicts; the dialog says so when there are other conflicts.
- In the sync preview, the "Exclude" field skips items by name or by `*`/`?` patterns. Excluded items are neither copied nor deleted. Items to be deleted on the target are now listed in an in-app dialog with their count and the first 50 paths.
- Copying and moving in the local panel show "Copying… n/m" progress and a Stop button.
- On Windows, remote files dragged to Explorer are no longer copied twice. Explorer gets the file list at once and reads the files while they are downloaded. The queue's retry, resume and speed limit features are kept. A drop that is cancelled in Explorer, paused or loses its connection ends without keeping Explorer waiting, and the remaining downloads are stopped.
- The external editor can now be used over FTP/FTPS, WebDAV and S3 too (UTF-8 text, at most 5 MiB). Before uploading, the app checks whether the file changed on the server; if it did, the differences open for review. Binary and large files can be edited externally only over SFTP.

### Sessions and identities

- Username, authentication method, key and password can be stored in the vault as an identity and linked to sessions. Editing an identity updates all linked sessions. "Unlink" leaves a copy in the session. When an identity is deleted, its details are copied to the sessions that use it, so no session loses its details.
- Groups can define a default username, identity, jump host and KeepAlive interval (group menu → "Group defaults…"). Fields left empty are taken from the nearest group and shown as placeholders in the profile dialog. Username and identity are inherited only by SSH and RDP sessions; in FTP and WebDAV an empty username still means anonymous login. The session list, command palette, "Copy ssh command" and the jump host picker show the inherited username. When a group is removed, its sessions keep the values they took from the group.

### Clipboard history

- Text copied or pasted in xaxa is stored encrypted with the vault key, only on this device, and is never synced or exported. The panel opens from the status bar, the command palette or with `Ctrl+Alt+Shift+V`. It offers search, filtering by source, copying again, pasting into the terminal, saving as a command and pinning.
- Up to 200 entries are kept for 30 days, and up to 50 pinned entries indefinitely. It can be turned off or cleared in Settings → Security & Vault.
- Passwords, private keys, tokens, one-time codes, credentials inside commands, text pasted at password prompts and clipboard content that password managers mark as secret are not saved. On GNOME Wayland this check is not possible, so text pasted from other apps is not saved; copies made inside the app are.

### Security

- A TOTP code copied in the profile editor is cleared from the clipboard after 30 s if the clipboard still holds the same code.
- Group defaults imported from an untrusted file cannot use an identity in this vault. Imported servers cannot pick up local credentials.

### Compatibility

- If the vault is opened and saved with an older version, identities not linked to any session, group defaults, and the session details of sessions that take their username only from a group are lost. Sessions linked to an identity keep a copy of its details, so they still connect in the older version; only the link is lost.

## [0.9.21]

### Updates

- A check made while an update is downloading, after it has been downloaded or after it has been installed now also asks the server. A version published later is found without restarting.
- A downloaded but not yet installed package is replaced by a newer version. If background downloading is on, the new version is downloaded. A download in progress is not interrupted; the check runs when the download finishes.
- If a newer version came out after an update was installed, the dialog and Settings say that this version will be offered after restarting.
- Text in the update dialog wraps instead of running past the dialog edge. Release notes are shown without Markdown markup and long links are broken. The download bar follows the theme.

### Connections

- In server stats, the `-L` button of listening ports opens a port below 1024 (e.g. 80, 443) on port + 8000 when there is no permission to listen on it locally (80 → 8080, 443 → 8443). The button shows the local address used. Other errors, such as port in use, are reported as before.

### File versions

- The previous content of remote files saved in the built-in or external editor is kept. Each editing session appears in History as a "File edited" entry with the number of added and removed lines.
- Restore compares the current file on the server side by side with the version to go back to. It says so if the file has since been changed by someone else, deleted or turned into a binary file, if the session points to another server, or if only line endings differ. Restores are added to History too and can be undone.
- Versions are stored encrypted with the vault key, only on this device, for 30 days. They can be turned off or cleared in Settings → Files & Transfers → File versions.

### History

- Every restore in History (tab, setting, session, session edit, snippet, group) first shows what will change and asks for confirmation. Password and key values are not shown.
- Differences are shown side by side, and the 500-line limit was removed. Unchanged lines are collapsed.

### File manager

- Letters typed to filter right after opening a folder with Enter are no longer lost. The typed text is applied to the new folder once it has loaded.
- The built-in editor now keeps CRLF line endings and the BOM. Before, every save converted the file to LF.
- Before saving over FTP, S3 and with sudo, the app checks whether the file changed on the server. If it did, you can cancel, reload or overwrite.
- A file edited in the external editor (SFTP) that changed on the server is no longer silently overwritten. Automatic upload stops and the differences open for review. For binary files you can choose to overwrite or to finish editing.
- The new "Open remote files with" setting decides whether double-click and Enter open the file in the built-in or the external editor, or ask every time. The "Open in external editor" button in the built-in editor asks about unsaved changes.

## [0.9.20]

### File transfer

- In the sync preview you can compare subfolders from local to remote or from remote to local. Over SFTP, deleting extra items on the target needs a separate confirmation.
- After SFTP and FTP/FTPS transfers you can compare SHA-256 values. The server needs `sha256sum` or `shasum` for SFTP, and `HASH` with SHA-256 support for FTP.
- Unfinished transfers of saved profiles are queued again on the next launch after confirmation. Uploads start over. The delete step of a move is not restored.
- In SSH profiles, one, two or four SFTP channels can be chosen for single-file uploads of 64 MiB and larger. The default is one channel. Unfinished files continue with one channel.
- Over SFTP, `fsync` is called before a file is replaced if the server supports it. Compatibility mode uses smaller packets and one channel. Local and SFTP copies can optionally keep safe relative symbolic links.
- SFTP and WebDAV can show free space. WebDAV checks ETags and transfers modification times on servers that support it. On Nextcloud, large new files are uploaded in chunks. A target created during a move is not overwritten.
- S3 retries on transient errors, deletes in bulk, and uploads and copies large files in parts. Saved profiles that use HTTPS can use local AWS credentials after confirmation.
- The S3 listing limit, remote search results that were cut off and file names that SFTP cannot handle are reported. FTP profiles can select Latin-1.

### Terminal and connections

- ZMODEM requests are detected in local and SSH terminals. To transfer, press the button and choose a single file. CRC-16 is used and files under 4 GiB are supported. A download does not replace an existing file.

- In shells that use OSC 133, `Ctrl+Shift+Up` and `Ctrl+Shift+Down` move between commands. The output of the last command can be copied, and failed commands are marked.
- Tabs show OSC 9;4 progress. OSC 9 and 777 notifications, Unicode graphemes, Sixel and iTerm2 images are optional. Apps that support mode 2031 can receive theme changes.
- A command draft can be sent to selected tabs or by profile tag. Scrollback can optionally be stored locally, encrypted.
- An SSH tab can be duplicated on the same connection. Server certificates are verified against `known_hosts` authorities. The key exchange method is shown in the toolbar. A forwarded SSH agent needs confirmation for every signature.
- Local FIDO2 keys can be generated with OpenSSH. To use one for connecting, load the key into the SSH agent.
- Tunnels have live traffic counters. Dynamic forwarding accepts SOCKS5 and HTTP CONNECT.
- Serial connections gain custom baud rates, Linux by-id paths, reconnecting, a hex view, line ending choice, local echo and line controls. Mark/Space parity can be selected on Linux and Windows.
- Telnet profiles can set TTYPE, NEW-ENVIRON USER and RFC 2217. AYT, IP and BRK commands are available from the terminal menu.

## [0.9.19]

- **VNC**: with a lossy (JPEG) quality, the screen is refreshed once losslessly after 1.5 s without changes, so text is sharp again. A blinking text cursor does not count as a change.
- **RDP multi-monitor**: a remote window can now be dragged from one monitor to another; before, the pointer stopped at the edge of the monitor where the drag started. With monitors of different scaling the pointer may drift during the drag and snaps back on release.
- **RDP**: FreeRDP composes the screen again by default, to stop stale or overlapping text after fast scrolling. GPU H.264 decoding is now an experimental setting (Settings, Terminal, Remote desktop).
- **RDP**: a session that no tab, wall preview, recording or monitor window shows asks the server to stop sending frames, which saves bandwidth and CPU.
- **Remote desktop**: new setting to invert the scroll direction in RDP and VNC.
- **RDP profiles**: choose the security protocol (automatic, NLA only or TLS only; `.rdp` files map `enablecredsspsupport:i:0` to TLS) and allow legacy TLS for Windows 7 / Server 2008 hosts with the FreeRDP 3 engine.
- **RDP profiles**: RD Gateway (signs in with the session credentials; its certificate must be trusted by the system, and it cannot be combined with a jump host or the IronRDP engine), printer and smart card redirection, admin (console) session, start program and load balance info for the FreeRDP 3 engines, also read from and written to `.rdp` files.
- **RDP multi-monitor**: with the FreeRDP 3 engine, a multi-monitor profile now starts the session with the full monitor layout instead of resizing after connect, so servers without Display Control (Windows 7, some xrdp) also get one window per monitor. Importing a `.rdp` file that sets a gateway, start program, admin session or device redirection shows a reminder to review them.

## [0.9.18]

- **RDP and VNC**: fixes dropped key releases, drags, clipboard, reconnects and recording shutdown under heavy traffic. Locking the vault now stops remote display, input and clipboard transfer.
- **VNC**: optional VeNCrypt X.509 support in profiles. The client now handles the server-side cursor and, on supported single-screen sessions, resolution changes. Fewer needless full-screen refreshes in Tight streams.
- **RDP**: the Linux DEB and RPM packages ship a FreeRDP 3 bridge; when it cannot be loaded the tab opens with IronRDP. Fixes multi-monitor layout, hardware decoding and device redirection in view-only mode. Monitor windows now receive only their own area for H.264 (YUV) and batched frames too.
- **Session info** shows the display queue, dropped messages and percentiles of the time from input to the first painted frame.
- **Remote desktop**: background RDP/VNC tabs no longer upload frames to the GPU or decode JPEG tiles; the screen is repainted once when the tab (or the desktop wall) shows it again. Native RDP audio keeps at most 250 ms queued, so latency cannot build up.
- **Theme**: switching between light and dark no longer crashes the window on WebKitGTK 2.54 with `WEBKIT_DISABLE_DMABUF_RENDERER=1` (common on NVIDIA and in VMs); the switch uses a CSS transition instead of the View Transitions API.

- **Desktop keyboard**: Alt+Tab, Super and other system shortcuts now reach the remote desktop right after entering fullscreen (the remote screen gets focus; before, it needed a click first). Shortcuts are captured in windowed mode too, and in multi-monitor windows. Fullscreen now uses the app window, so Escape and the F key no longer leave fullscreen and reach the remote instead. One desktop tab can no longer release another tab's capture, and a failed capture is reported once.
- **Desktop keyboard**: Ctrl+Alt+Home works again in the real app (it releases the keyboard and, in fullscreen, focuses the toolbar).
- **RDP**: fixes torn, partly stale screens under heavy screen activity (0.9.17 regression with the built-in engine): once a frame has to be dropped, the stream now skips frames until it catches up and then repaints the whole screen, instead of letting new frames in so the repaint never came.
- **RDP**: a held key (e.g. Alt in Alt+Tab) no longer sends a release on every auto-repeat with the built-in engine; key releases are no longer dropped when the input queue is full (no stuck keys); with the "Auto" keyboard layout, the layout is now picked from the system language instead of the server default, so Turkish and AltGr characters come out right.

## [0.9.17]

Remote desktop reliability and VNC performance: VNC Tight (with JPEG) and ZRLE encodings, automatic VNC image quality, UTF-8 VNC clipboard, a self-healing RDP frame stream, smoother touchpad scrolling and more session stats. Existing profiles and vaults load unchanged.

- **VNC**:
  - Tight (JPEG, palette, gradient, fill) and ZRLE encodings use far less bandwidth than Zlib/Raw. JPEG tiles are decoded by the WebView off the main thread and drawn in arrival order.
  - Image quality follows the measured link speed (lossless, high, low bandwidth) and can be fixed per session from the session info popover.
  - The clipboard is sent as UTF-8 when the server supports the extended clipboard (for example TigerVNC), so non-Latin text arrives intact in both directions.
  - Session info shows server updates per second, wire bandwidth, encoding and quality.
- **RDP**:
  - A full frame queue no longer closes the loopback stream: frames are dropped and the whole screen is repainted once the queue drains. If the stream does close, it reconnects with backoff.
  - Monitor windows receive only their own area of the remote desktop, and their resources are released when the window closes.
  - The DPI scale follows the window to a monitor with another scale factor.
  - View-only is enforced for input, recording errors are reported, and the embedded-engine fallback is explained.
- **Input**: touchpad scrolling accumulates small movements instead of sending a full wheel notch each time; a new **Scroll speed (RDP/VNC)** setting.
- **Stats & fullscreen**: latency, jitter and stream reconnects in session info. The fullscreen toolbar shows FPS and latency, has a shortcut-capture toggle, and `Ctrl+Alt+Home` moves keyboard focus to it.
- **Recording**: browser recordings are written to disk while recording instead of being held in memory.
- **Development**: `npm run dev:isolated` runs a separate dev app (own identifier, port and keychain entry) next to the installed app.

## [0.9.16]

Major Remote Desktop (RDP & VNC) upgrade: embedded 60 FPS hardware-accelerated `libfreerdp3` H.264/AVC444 engine with native audio, multi-monitor span, bidirectional text & image clipboard, dynamic resolution, WebGL2 GPU YUV rendering, screen recording and screenshot annotation, and full UI/UX polish. Existing profiles and vaults load unchanged.

- **High-performance embedded RDP engine (`libfreerdp3` + WebGL2 GPU YUV)**:
  - In-tab RDP sessions automatically use embedded `libfreerdp3` when installed (Linux/macOS, with automatic pure-Rust `ironrdp` fallback on Windows or when `libfreerdp3` is absent).
  - Supports MS-RDPEGFX `AVC444v2` / `AVC444` / `AVC420` H.264 decoding via `libavcodec` (with optional VA-API / CUDA / VDPAU / VideoToolbox / D3D11VA hardware decode and automatic CPU fallback) rendered directly to WebGL2 via GPU YUV420/YUV444 FBO shaders and zero-copy vectored localhost WebSocket streaming.
  - Pixel-exact `REGION16` dirty-surface synchronization keeps `SurfaceToCache`, `CacheToSurface`, `SolidFill`, `ClearCodec`, and GPU `SurfaceToSurface` scrolling artifact-free and strictly ordered.
  - Real wire network bandwidth, server frame rate, active codec, and hardware-decode status are shown in the session info popover.
- **Audio & microphone**:
  - Native Windows 11 / Server RDP audio playback (`rdpsnd` SVC & `AUDIO_PLAYBACK_DVC` DVC) and optional microphone redirection (`audin`) with zero-click per-tab mute/unmute.
- **Multi-monitor & dynamic resolution**:
  - Automatic display resize (`DISP` dynamic resolution) matches the tab or fullscreen viewport, with HiDPI scaling presets and smart zoom/pan.
  - Span RDP sessions across multiple real local monitors (secondary monitor windows use GPU UV cropping with matched monitor geometry and clean exit).
- **Clipboard, files & input**:
  - Bidirectional text and image (`PNG` / Windows `CF_DIB`) clipboard sync (`CLIPRDR`), plus shared folder mapping (`RDPDR`) and `.rdp` file import/export.
  - Fullscreen keyboard capture grabs `Alt+Tab`, `Win+L`, and system shortcuts cleanly (with `Ctrl+Alt+Home` release hint), plus server cursor shapes (`rdpPointer`), Shift+Right-Click lock sync, and extended special-key menu.
- **Capture, recording & UI/UX**:
  - Configurable default media save directory in Settings (with OS Videos default) and clickable save toast to open captures immediately.
  - Built-in MP4 screen recording (`ffmpeg`), screenshot annotation overlay, multi-session Desktop Wall overview, pop-out & dock-back tab controls, and full localization across all 10 languages.

## [0.9.15]

New protocols and remote AI agent support: S3, WebDAV/WebDAVS, VNC and RDP sessions (VNC and RDP optionally through an SSH jump host), pasting clipboard images into SSH sessions, custom SSH ProxyCommand, private keys stored in the vault, container and service tabs in server stats, and many transfer and UI fixes. Existing profiles and vaults load unchanged.

- **Security**:
  - RDP verifies the server's TLS certificate. An untrusted certificate is shown with its host, reason and SHA-256 fingerprint and, once confirmed, pinned for that host and port in the vault (like FTPS); a changed certificate shows a warning that must be confirmed.
  - VNC and RDP view-only mode is enforced by the backend too: while it is on, pointer, keyboard and clipboard input never reaches the remote desktop.
- **S3 and WebDAV**: new S3 / S3-compatible (AWS Signature V4, custom endpoint and region, optional bucket, path-style addressing for MinIO and self-hosted servers) and WebDAV / WebDAVS (optional base path) profiles open in the dual-pane file manager with the transfer queue. Secret keys and passwords can be saved in the vault.
- **VNC and RDP**: new remote desktop profiles open as tabs, directly or through a saved SSH profile as jump host (tunnelled in memory, no local port is opened). RDP supports an optional Windows domain and Network Level Authentication; VNC supports password authentication. The toolbar has Fit / 1:1 scaling, view-only, special keys (Ctrl+Alt+Del, Super), screenshot to PNG and fullscreen; VNC can also send the clipboard and refresh the screen.
- **Protocol picker and quick connect**: the new session dialog groups protocols into Terminal, File transfer and Remote desktop. Quick connect and the command palette accept `s3://`, `webdav://`, `webdavs://`, `vnc://` and `rdp://`.
- **Images for AI agents over SSH**: pasting an image (with no text) into an SSH pane uploads it to `/tmp/xaxa-paste-<id>.<ext>` on the server (owner-only permissions) and pastes that path into the same pane, so AI coding agents on the server can open it. The uploaded files are deleted when the connection closes. With Windows-style `Ctrl+C` / `Ctrl+V` on, `Ctrl+V` in a local pane with no text on the clipboard now reaches the program, so a local agent can read a clipboard image itself.
- **SSH**:
  - Custom ProxyCommand per profile (for example `cloudflared access ssh --hostname %h`, AWS SSM or `nc`), with `%h`, `%p`, `%r` and `%%`. `~/.ssh/config` import now keeps other ProxyCommands too (`ssh -W` still becomes a jump host).
  - A private key can be imported or pasted into the encrypted vault, so the profile works on every device that opens the vault without a local key file. Storing only the key path remains the default.
  - X11 forwarding also reaches local X servers that only listen on the Linux abstract socket (for example WSLg, where `/tmp/.X11-unix` is read-only).
  - The "Install public key" (`ssh-copy-id`) button is back, and it can no longer hang while opening the channel.
- **Server stats**: Containers (Docker / Podman) and Services (systemd) tabs with one-click Shell and Logs buttons that run the command in the terminal.
- **Editor**: saving a remote file without write permission offers "Save with sudo".
- **Fixes**:
  - S3 and WebDAV downloads write to a part file and replace the target only when complete, so a failed or cancelled download no longer truncates the existing local file. Cancel stops S3 and WebDAV transfers, and Pause is no longer offered for them because they cannot resume. Relative local paths are rejected.
  - Command history is no longer wiped when the history file cannot be read, including during a password change.
  - VNC and RDP sessions that close right after connecting no longer leave their SSH jump connection open.
  - A write error from a replaced or stopped session log no longer marks the new recording as failed.
  - SCP download part file names stay within the file name length limit.
  - IPv6 hosts are shown in brackets in S3 endpoints and `host:port` tab titles.
  - The blue pane color stripe is visible again; dragging a file manager column edge ends cleanly when the pointer is lost; key generation inputs survive the panel being reopened.
- **UI and accessibility**: loading states of file panes, history and SSH config import are announced to screen readers, every profile field error is announced, and missing SFTP, WebDAV, S3, VNC and RDP error messages are translated in all 10 languages.
- **Dependencies**: added `ironrdp` (RDP), `reqwest` and `quick-xml` (S3 and WebDAV) and `des` (VNC authentication); the hand-written SHA-1 used for TOTP and hashed `known_hosts` is replaced by the `hmac` and `sha1` crates. `ironrdp` 0.13 still pulls in older `rsa`, `crypto-bigint` and `curve25519-dalek` versions with known advisories (RUSTSEC-2023-0071, RUSTSEC-2026-0387, RUSTSEC-2026-0620); none of the affected code paths is used by the password-based RDP client or built with a stable compiler, and they will go away with the next `ironrdp` release.
- Quality: shared code paths for connections, transfers and dialogs (no intended behavior change), many new app tests, and a faster parallel end-to-end test suite.

## [0.9.14]

Security and polish release: resetting the vault now closes every live session, FTPS certificates are pinned by fingerprint, SFTP saves never truncate a file in place, deb/rpm installs learn about new versions, and many sidebar, settings and status bar fixes. Existing profiles and vaults load unchanged.

- **Security**:
  - Resetting the vault from the lock screen closes all open terminals, SSH, SFTP and FTP sessions, port forwards, X11 forwarding and external edits. Before, reset followed by creating a new vault gave access to the previous owner's live sessions without the old password.
  - FTPS/FTPES: accepting an invalid certificate now pins its SHA-256 fingerprint for that host and port (stored in the vault, like SSH host keys) instead of accepting any certificate for the rest of the tab. The prompt shows the host, the reason (unknown CA, expired, wrong hostname) and the fingerprint; a changed certificate shows a warning that must be confirmed. Valid certificates still connect without a prompt.
  - SFTP: saving a text file into a folder that is not writable is refused and the file stays unchanged, instead of being overwritten in place (a disconnect mid-write could leave it empty or partial). When a replace fails and its rollback fails too, the error names the backup file.
- **Updates on Linux packages**: `.deb` and `.rpm` installs now check for updates (with the same consent and setting) and show the new version with an "Open release page" button to download the new package. They still never download or install by themselves.
- **Report a bug**: a bug button in the status bar (and the command palette action) opens a prefilled GitHub issue form with only the app version and OS. Nothing is sent automatically.
- **Sidebar**: a plain click selects a single host without opening the bulk bar, which now appears for two or more selected rows (Ctrl/Cmd+click, Shift+click, Shift+arrows, Ctrl+A). Clicking empty space clears the selection, hidden rows (search, collapsed group, deleted) leave it, and arrow keys reach collapsed group headers. The session list shows a loading state and an error with Retry.
- **Settings**: the settings dialog keeps one fixed size across categories; only its content scrolls, starting at the top for each category.
- **Context menus**: only long menus (more than 15 items) show the filter box; short menus such as the session menu open without it. Focused menus support first-letter type-ahead.
- **Undo and workspaces**: Undo toasts for resetting all shortcuts, deleting a highlight rule or a file manager bookmark, and clearing recent sessions. Workspaces are deleted with Shift+Enter (with Undo) instead of Shift+click, a taken name gets a number instead of being overwritten, and the toast says when the 20-workspace limit dropped the oldest one.
- **Status bar and UI**: the status bar fits narrow tab windows (text truncates, secondary buttons hide), multi-exec buttons say what they do, and the "connection lost" toast closes once auto-reconnect succeeds. Workspace, expect rule and status bar texts are translated in all languages, expect rule fields have accessible names, and right-to-left layouts mirror forwarding arrows and the toast timer.
- **Dependencies**: updated `russh` (0.66; same key exchange and cipher order, no CBC or SHA-1 key exchange), `aes`, `sha2` and `windows`.
- Release and CI hardening: releases are built only from commits on main that passed CI.

## [0.9.13]

Command line and link launcher, workspaces, serial, SCP and expect support, UX guardrails for production servers, and portable and package-manager builds. Existing profiles and vaults load unchanged.

- **Launcher**: open sessions from the command line (`--profile <name>` with optional `--sftp`, `--local`, or `ssh` / `sftp` followed by `user@host[:port]` with `-p`, `-l`, `-i`) or from `ssh://`, `sftp://`, `ftp://`, `ftps://`, `ftpes://` and `telnet://` links. XAXA Terminal registers as a handler for `ssh://`, `sftp://` and `telnet://` links (on Windows without overriding the current default). Requests wait until the vault is unlocked.
- **Workspaces**: save the open tabs and pane layout as a named workspace and reopen or delete it from the command palette.
- **Serial profiles**: serial ports can be saved as profiles (baud rate, data bits, parity, stop bits, flow control) and logged automatically like SSH and Telnet.
- **Expect / auto-respond**: per-profile rules send a response when a text pattern appears in SSH, Telnet or serial output, once or repeatedly.
- **SCP fallback**: the SFTP side panel falls back to SCP on devices without an SFTP subsystem.
- **Production guardrails**: panes of red-tagged hosts show an accent bar, are not added to multi-exec automatically, and confirm risky or multi-line pastes.
- **Server stats**: listening TCP ports are listed with one-click `-L` port forwarding.
- **Terminal path actions**: open a selected remote path in the external editor or download it over SFTP.
- **Identity presets and snippets**: the profile dialog offers the username, authentication and key of existing profiles as reusable identity presets; snippets that match the host's tags or group are ranked first.
- **Synced vault**: external changes to `vault.xaxa` (for example from a sync folder) are merged and reloaded live.
- **UI/UX**: refreshed look across the sidebar, tabs, dialogs, transfers and toasts ("Dismiss all"), theme changes use a View Transition (skipped with reduced motion), a resizable transfer list with retry counts, and a "Load into form" action for port forwards. The interface size and accent color settings were removed.
- **Packaging**: a Windows portable zip (the vault and history stay in a `data` folder next to the executable; in-app updates are off), and Homebrew, Scoop and Winget manifests attached to each release. A SignPath.io code signing step is prepared but not active yet, so 0.9.13 builds are unsigned.

## [0.9.12]

UX release: bulk actions, tags and notes for hosts, a footer drawer (snippets, history, transfers, connections, What's new), an encrypted local history with Restore, terminal tabs that move to their own window, and many file manager, keyboard and accessibility improvements. Existing profiles and vaults load unchanged.

- **Changed shortcuts**: Ctrl+Shift+W closes the tab and the new Ctrl+Shift+X closes the pane; Ctrl+Shift+D always splits right and Ctrl+Shift+O splits down; Ctrl+Shift+Y reopens the last closed tab. Also new: rename tab (Ctrl+Shift+F2), move tab (Ctrl+Shift+PageUp/PageDown) and the shortcut list (Ctrl+Shift+H). Shortcuts you changed yourself win over new defaults.
- **Sidebar and hosts**:
  - Select several hosts to open them all (as tabs or tiled), edit shared fields and tags, move them to a group or delete them, from an Actions… button, group menus or keyboard shortcuts.
  - Host tags and notes, shown as chips and searchable with `tag:`.
  - Deleting a profile no longer asks for confirmation: it hides at once and an Undo toast (or Ctrl+Z) brings it back. Deleted profiles also go to a profile trash.
  - Context menus have submenus, disabled items and a filter for long menus. Home has a getting-started checklist and can clear recent sessions.
- **Footer drawer**: Snippets, History, Transfers, Connections, What's new (with a release notes link) and GitHub open from the status bar. Snippets moved here from the sidebar.
- **History and restore**: activity is recorded to an encrypted local history in the vault and can be restored from the History panel (a disabled Restore says why). Vault exports include settings; importing applies them only when you opt in.
- **Tabs and terminal**:
  - Drag a terminal tab out to move it to a new window with its live session, and back. Tab windows are not restored on the next launch.
  - Tabs keep the session name; titles set by programs (OSC) are opt-in and off by default.
  - Telnet hosts open in split panes. Pasted bracketed-paste markers are stripped, and OSC 8 links go through the same Ctrl/Cmd+click check as other links.
- **File manager**: keyboard navigation with type-ahead, compare, bookmarks with a star in the path bar, better drag and drop, owner ids, symlink targets and "Show in file manager". Ctrl+D and Tab stay in the file manager. Images can be previewed over FTP (size-capped), and quick look previews local images.
- **Settings and app**: a settings file with reset, UI scale, accent color and setting search. SFTP/FTP tabs show why they disconnected, and the vault locks after the OS sleeps.
- **Accessibility**: dialogs are named by their heading and start focus in their content; error toasts stay until dismissed and have a Copy button.
- **Security**: connect once to an unknown host without saving its key, and host key prompts name the jump host they belong to. Updated `p521` and `ecdsa` for a published advisory.
- **Protocol fixes**:
  - FTP: a download's part file is kept on 425/426 and synced before the rename; names keep leading and trailing spaces in LIST output; names skipped as unsafe in a folder download are reported, like SFTP.
  - SFTP: an upload cut off mid-write keeps its part file; temp and part file names stay within 255 bytes.
  - Folder transfers report links and special files they skip.
  - Telnet: a bare CR is sent as CR NUL, and TCP keepalive ends sessions whose peer vanished.

## [0.9.11]

Feature release: SSH sessions can forward X11 (`-X` / `-Y`, with an X server such as VcXsrv or X410 on Windows), SSH and Telnet sessions can be logged automatically to timestamped files, and keyword highlighting colors matches in terminal output with optional notifications from background tabs. All three are off by default; existing profiles and vaults load unchanged.

- **Automatic session logs**: SSH and Telnet sessions have a new "Log sessions automatically" option (off by default). Every connection is recorded from its first byte to `<session name>_<YYYY-MM-DD_HH-MM-SS>.log` in the log folder (Settings › Terminal, which shows the full path; default `logs/sessions` in the app's local data folder), as plain text with an optional `[YYYY-MM-DD HH:MM:SS]` prefix per line (on by default) or raw output. Each reconnect or restart starts a new file; existing files are never overwritten. If the log file can't be created within 10 seconds, the shell doesn't open and the error names the folder and how to fix it. The recording badge's tooltip shows the log file. Logs are not encrypted and may contain sensitive output; on Linux and macOS they are readable only by you (0600). Serial ports have no saved sessions and are not logged automatically; manual recording works as before.
- **Keyword highlighting** (Settings › Terminal or the command palette, off by default): rules (comma-separated words with a whole-word option, or a regex; match case; a color from the terminal palette) color matching words in terminal output, with defaults for errors, warnings and success. Rules can be reordered (higher wins on overlap), errors are shown inline, and a preview line shows the result. Regexes run in a background worker: one that takes too long is turned off instead of freezing the terminal. A rule can also send a desktop notification when new output matches in a background tab (at most once per 30 s per tab). Output, copy, session logs and recordings are unchanged; full-screen programs (vim, less, htop) and text the program already colored are not recolored.
- **SSH X11 forwarding**: new per-profile "Forward X11 (-X)" option (off by default) with an optional "Trusted (-Y)" mode, like OpenSSH. The server only gets a random fake cookie; each X11 connection must present it before the real cookie (in -X mode an untrusted one from `xauth`, made once per connection) is passed to the local X server. -X never falls back to trusted access. Works through ProxyJump and in split panes. Unix sockets, TCP displays and XQuartz launchd sockets are supported. Windows has no built-in X server: install one such as VcXsrv, X410 or Xming (new "X11 display" setting, default `127.0.0.1:0.0`). On Windows, ticking X11 forwarding preselects trusted mode, because those X servers usually come without xauth, which untrusted mode needs. `ForwardX11` / `ForwardX11Trusted` from `~/.ssh/config` and PuTTY's X11 forwarding flag are imported (trusted preselected on Windows); trusted mode is cleared when importing a vault export.
- Home tagline is back to the brand signature "Your server. Direct." (Turkish: "Sunucun. Doğrudan.").

## [0.9.10]

Brand and fix release: the app moves to the XAXA brand v3 colors, logo and icons, the blank white window after Windows login or an update is fixed, and FileZilla imports no longer force TLS. No change to transfers, connections or the vault.

- **Windows: blank window at startup**: the main window could stay white after starting at login or relaunching after an update until the tray or taskbar icon was clicked. WebView2 native occlusion tracking is now disabled for the main window.
- **FileZilla import**: sites using FileZilla's default "Use explicit FTP over TLS if available" are imported as plain FTP instead of FTPES, so servers without TLS connect after import. "Require explicit FTP over TLS" still imports as FTPES.
- **Brand v3**:
  - UI colors follow the XAXA color system v3 (status tones, lines and washes, form control borders at 3:1 or more, Signal Pink focus and accents in dark). Connection dots, progress and strength bars, the broadcast ring and invalid field borders use the brand indicator tones.
  - New terminal ANSI palettes (Ink for light, Obsidian for dark); pink is only used for the cursor.
  - New logo geometry for the app icons, favicon, Home, lock screen and README.
  - Brand terminal, server, SFTP and info icons; SFTP/FTP sessions get their own icon in tabs, the sidebar, the command palette and Home.
  - Tray menu and close-to-tray help say "XAXA Terminal"; Home shows the tagline "Your terminal. Direct." (Turkish: "Terminalin. Doğrudan.").

## [0.9.9]

Layout fix release: the file manager, toolbars and dialogs no longer squash, cut or misalign controls in narrow windows and panes. No change to transfers, connections or the vault.

- **File manager**:
  - Fixed the Name column shrinking to a few letters in a narrow pane on Linux (WebKitGTK), a regression in 0.9.8.
  - Path breadcrumbs fold the leading folders into "…" (click to go there) and keep the current folder readable instead of cutting every segment.
  - The local and remote panes keep the same height and alignment: one row of actions and one row for the filter. In a narrow pane, New file/folder, Upload and Find on server move to a "⋯" menu.
  - Bookmarks (list, Open, Add, Remove) wrap as one group; the list is no longer squashed to two letters.
  - The transfer list takes less height in short windows.
- **Server stats bar** hides items that do not fit as a whole (in priority order) instead of cutting text such as uptime or speed in half; everything is still in the details popover.
- **Terminal**: the search bar and the "Connection lost" / reconnect cards fit in narrow split panes.
- **Tabs**: titles stay readable with many tabs open (the close button of inactive tabs shows on hover and takes no room), and the active tab scrolls into view when the window shrinks.
- **Sidebar**: the Snippets and Local terminal sections share at most 40% of the height, so the session list is no longer squeezed.
- **Home**: the action cards show their descriptions again instead of raw translation keys.
- **Dialogs**: Settings keeps one height across categories and aligns the shortcut list; port forwarding drops to one column in a narrow window; long context menu labels are cut with the full text on hover; the `~/.ssh/config` tab reads correctly in Arabic.
- **Primary buttons** use a deeper pink with white text (5.6:1 contrast).

## [0.9.8]

Transfer clarity release: failed uploads and downloads say what went wrong and what to do, the transfer panel shows queue state at a glance, and FTP folder uploads no longer stop at the first refused file. No change to integrity checks or the vault.

- **Readable errors (FTP, SFTP, local disk)**:
  - FTP replies are named instead of shown raw: 553 "server refused to create this file (no write permission or name not allowed)", 550 permission denied or not found, 552 quota, 452 server disk full, 450 file busy, 421 server closed the connection, 530 not logged in, 554 cannot resume. The server's own reply is kept next to the explanation. This applies everywhere errors appear (transfers, delete, rename, new folder, permissions).
  - SFTP servers reporting a full disk, quota or read-only file system get their own messages; a full local disk and (Windows) a file locked by another program are named too.
- **Transfer panel**:
  - Filters: All / Active / Queued / Failed / Completed with counts; the header shows overall progress, live speed and time left, and a failed count.
  - A folder transfer where only some files failed is shown as partial ("4,267/4,273 · 6 failed") with the reasons grouped ("Permission denied ×4 · Quota exceeded ×2") instead of a red error.
  - Expanding a row shows the explanation, the server reply, the failed files and actions: retry only these files, retry from zero, show in folder, copy details for support.
  - Busy-server, temporary server errors and dropped connections retry automatically (2 s, 8 s, 30 s) with a countdown; permanent errors never do. Rows waiting for a reconnect say so.
  - Right-click menu, multi-select (Ctrl/Shift), keyboard navigation (arrows, Enter, Delete, R), remove single finished or failed transfers, clear completed / failed / all finished.
  - The transfer log can be filtered to errors or skipped items, searched and copied.
  - Several failures at once produce one notification instead of a toast each; failures also notify the system when the window is in the background.
  - Server-to-server copies show in both connections' panels.
- **FTP folder uploads** skip files the server refuses (550/553/450) and continue with the rest, then list what was skipped and why. A full disk, quota or session error still stops the upload, and a file that existed on the server before the upload is never deleted.
- **Conflict dialog**: marks the newer and larger side and shows how many conflicts remain for "apply to all"; files skipped by the rule are counted on the transfer.
- **Status bar** shows a transfer summary (active count, progress, failures); the command palette can retry failed and clear finished transfers.
- **File manager**: fixed names shrinking to a few letters in a narrow pane with more than 200 entries (for example after showing hidden files).
- **Windows**: the first two minutes of startup are written to `%LOCALAPPDATA%\com.xaxa.terminal\logs\startup.log` (local only) to diagnose the white window some users still see after an update.

## [0.9.7]

Adaptive networking release: transfers and connections adjust to the server and the link instead of fixed guesses, plus Windows fixes for startup and drag-out. No change to integrity checks or the vault.

- **FTP / FTPS / FTPES**:
  - Passive or active data mode is picked automatically: after connecting, a background probe times both on the transfer connection and the faster one is used and remembered per server until the app quits. A profile with active mode turned on still forces active mode.
  - Transfer connections are pooled: transfers on one server run in parallel (Settings > Transfers), and folder downloads fetch small files over several sessions. When a server refuses extra logins (421/530), the pool stays at the number it accepted. 1000 small files at 20 ms: 47 s → 15 s.
  - The global speed limit now applies to FTP as well as SFTP.
  - Fixed: after one session fell back to active mode the other stayed passive and could close the connection on its next error. The mode probe gives up on active mode after 2 s, so servers that cannot connect back keep passive mode.
  - The idle transfer connection is kept alive, the control connection uses Happy Eyeballs, and system root certificates are loaded once per run.
- **SFTP**:
  - Folder transfers keep their parallel small-file workers when a speed limit is set.
  - Recursive delete, chmod/chown, folder planning and server-to-server copies run in parallel (100 ms link: chmod 14.7 s → 2.9 s, delete 13.8 s → 2.7 s, server-to-server copy 85 s → 11 s).
  - Long links get 64 reads in flight and a 32 MiB window (100 MiB download at 20 ms: 229 → 346 MiB/s); concurrent large uploads get their own channel (4 uploads at 20 ms: 42 → 150 MiB/s total).
  - Request timeout raised from 60 s to 300 s, so downloads over very slow links no longer fail.
- **SSH and terminals**:
  - SSH, proxy, telnet and FTP connect with Happy Eyeballs (RFC 8305): a host whose IPv6 address is silently dropped connects over IPv4 within 250 ms instead of timing out.
  - SSH shell output is flow-controlled like local terminals, so large outputs no longer lose data in the terminal; beyond a 16 MiB backlog the oldest output is dropped, so Ctrl+C on a flood shows the prompt within seconds.
  - AES-256-GCM is preferred over ChaCha20-Poly1305 on x86_64 and aarch64.
  - Terminals in background tabs stop rendering until the tab is shown.
  - Server stats polling slows down for servers that answer slowly.
- **Transfers**:
  - The parallel transfer limit applies per connection, so one busy server no longer holds back the others.
  - Finished transfers show file count, size and duration; clicking a transfer opens its details (paths, status, speed, transferred files).
  - The file list refreshes once per batch of finished transfers instead of after each one.
- **Windows**:
  - Fixed the white window after starting with Windows or after an update: the window is shown once the page has loaded, and WebView2 visibility is resynced on the first show.
  - Remote files and folders (SFTP and FTP) can be dragged straight to Explorer or the desktop: the download starts on drop, shows in the transfer list and can be cancelled. Paths too long for the drag API show an error instead of closing the app.

## [0.9.6]

Performance release: transfer settings tuned from measurements against local in-process SFTP and FTP/FTPS servers. No change to integrity checks, timeouts or the vault.

- **SFTP**: folder transfers move up to 12 small files at once instead of 6; on a 20 ms link, 1000 small files transfer about twice as fast.
- **FTP / FTPS / FTPES**: transfers read and write in 256 KiB chunks instead of 64 KiB; single-file throughput on fast links roughly doubles.
- **FTP connect on firewalled servers**: when a server's passive data ports are silently dropped, the switch to active mode now happens after 5 s instead of the OS connect timeout (~21 s on Windows, 30 s elsewhere), and later connections to the same server start in active mode until the app quits.
- **Benchmarks**: ignored `cargo test` benchmarks for SFTP and FTP/FTPS, with results and method in `benchmarks/findings/13-*` and `14-*`.

## [0.9.5]

Brand release: XAXA Terminal moves to the XAXA brand system v1.0 (new mark, colors, terminal palette and icons). No change to connections, transfers or the vault.

- **Identity**:
  - New mark with an open vertical channel between the chevrons, drawn in three size tiers; app, window, tray and installer icons use it, with a hand-aligned 16 px version.
  - The home screen shows the XAXA Terminal lockup; the lock screen plays the brand opening motion once (skipped with reduced motion).
- **Colors**:
  - Ink and Paper neutrals replace the previous grays; Signal Pink is the single accent; success, warning, danger and focus colors follow the brand tokens.
  - Primary buttons, checkboxes and badges use Ink text on pink (white on pink is only 3.3:1).
- **Terminal**: XAXA Dark palette on an Ink background, pink block cursor, selection in deep pink.
- **Interface**:
  - Icons are drawn in the brand style (1.5 px stroke, square ends, sharp corners); terminal, server, check and key icons come from the brand set.
  - Section labels are lowercase mono instead of spaced capitals; motion uses the brand easing.
  - Turkish text consistently addresses the user as "sen".
- **Docs**: README header, social preview and product descriptions follow the brand ("No account. No cloud. No telemetry.").

## [0.9.4]

Feature release: FTP transfer resume and active mode, proxy passwords, TOTP autofill, more key types, serial line settings and a richer `~/.ssh/config` import.

- **FTP**:
  - Paused, retried and interrupted FTP/FTPS/FTPES transfers continue where they stopped (`REST`/`APPE`), falling back to a full transfer when the server refuses; a part is only resumed onto the same unchanged source.
  - Per-profile active mode, imported from FileZilla (`data_mode_override` and the older `PasvMode`).
  - A server that refuses `AUTH TLS` gets a clear "server does not support TLS (FTPES)" message instead of a raw reply; there is no silent downgrade to plain FTP.
- **SSH**:
  - HTTP CONNECT and SOCKS5 proxies accept a password, saved in the vault and only sent to the profile's own proxy; a missing or rejected proxy password is asked for.
  - A TOTP secret per profile fills one-time-code keyboard-interactive prompts automatically (once per attempt) and shows the current code in the profile and verification dialogs.
  - The key generator creates RSA (3072/4096) and ECDSA (P-256/P-384/P-521) keys besides Ed25519.
- **Import**: `~/.ssh/config` `LocalForward`, `RemoteForward` and `DynamicForward` become saved tunnels; `ProxyCommand ssh -W %h:%p …` becomes a ProxyJump; unsupported entries are listed per host.
- **Serial**: data bits, parity, stop bits and flow control (default 8N1, no flow control), kept on reconnect and session restore.
- **Transfers**: folder transfers skip entries that fail on their own (access denied, vanished, invalid names) and report how many were skipped.
- **Terminal**: in programs that use the mouse (tmux, vim, mc…), right-click goes to the program; Shift+right-click opens the XAXA menu.
- **Fixes**:
  - Tray Quit no longer flashes the hidden window when there is nothing to confirm; a failing confirmation dialog no longer quits over pending work.
  - Closing an FTP tab deletes a paused upload's partial file before disconnecting.

## [0.9.3]

Reliability and security release: a full audit of connection, transfer, import and vault code, with fixes for data-loss, security and platform-specific bugs.

- **Security**:
  - Remote archive extraction fails closed: listing errors, truncated listings and archives with symlinks or hard links are rejected.
  - A saved password is only used over its profile's own protocol (an SSH or FTPS password never goes out over plain FTP).
  - Known RSA host keys prefer rsa-sha2-512/256 over SHA-1 `ssh-rsa` (no false "host key changed" warning on OpenSSH 8.8+).
  - known_hosts import rejects wildcard, negated, `@cert-authority` and `@revoked` lines; `[host]:22` matches `host`.
  - Connection dialogs reset the password, save option and host-key confirmation for every queued prompt.
  - Locking the vault closes dialogs holding decrypted passwords (import, sessions, snippets) and cancels pending prompts.
  - UNC paths (`\\server\share`) are rejected for imports, the vault folder and ssh config `Include`/`IdentityFile`.
  - Server-provided names are checked before recursive delete, chmod and download; downloads no longer follow local symlinked folders.
- **Data safety**:
  - Unsaved remote editor text is counted in tab, pane and quit confirmations, including text kept after a connection drop; closing without saving no longer leaves a stale warning.
  - Quit confirmation covers macOS Cmd+Q from the app menu, counts offline external edits and saves the session before quitting.
  - Changing the vault password keeps changes synced from another device.
  - Renaming a file onto a hard link or a case variant no longer silently does nothing or overwrites another file; copying a folder into itself through a symlink is refused.
  - Parallel downloads to names that differ only in case no longer write the same file on Windows/macOS.
- **SSH**:
  - Multi-hop ProxyJump chains ask for and send each jump host's own password.
  - Dead connections are no longer reported alive after sleep or a network change; focus probes are throttled and skipped offline.
  - Disconnecting and quitting no longer hang on unreachable servers; server stats wait at most 5 s.
  - `ssh-copy-id` keeps the last key intact when `authorized_keys` has no trailing newline.
- **FTP**:
  - Implicit FTPS sends `PBSZ 0`/`PROT P`; IPv6 servers use EPSV.
  - Strict servers that ignore or reject `LIST -a` show folder contents; MLSD falls back to LIST; connection errors during login are reported.
  - Partial uploads are deleted under the transfer lock and not over a dead connection; real errors (e.g. disk full) are no longer shown as "Cancelled".
  - Long file names download correctly; refused subfolders are not created locally.
- **Transfers**:
  - Transfers resume after a reconnect even when they failed just before the disconnect, after a manual reconnect, and only once both sides of a server-to-server copy are back.
  - Speed and ETA are correct for restarted FTP transfers.
  - Files dropped on a terminal go through the transfer queue (progress, cancel, quit protection), one drop at a time.
- **Terminal**:
  - A lost flow-control acknowledgement no longer slows the local terminal down permanently.
  - Resize events apply in order; writer tasks no longer spin the CPU after a session ends.
  - Broadcast input asks before multi-line pastes and snippets.
  - Serial sessions survive a slow device and reopen reliably on Windows.
- **Keyboard and UI**:
  - Ctrl+, works on Russian, Arabic and AZERTY layouts; Ctrl+Numpad* no longer zooms; macOS Cmd shortcuts work inside the terminal.
  - Shortcut hints show your own key bindings; IME composition no longer triggers shortcuts.
  - Switching the file manager between one and two panes keeps the remote folder.
- **Import**:
  - MobaXterm: groups from `.reg` exports, IPv6 gateways, 3-field Telnet lines and key paths; Telnet passwords are no longer decrypted; UTF-8 code page systems decode ANSI files correctly.
  - FileZilla: FTP and FTPES sites, and no false "locked password" warnings.
  - ssh config files with a UTF-8 BOM keep their first host.
- **Earlier fixes on this release** (FTP reliability, data-loss guards, Windows keyboard and import gaps):
  - FTP keeps the transfer queue across disconnects, lists dotfiles, keeps idle sessions alive and imports MobaXterm/FileZilla FTP sessions.
  - Confirmation before quitting or closing tabs with unfinished transfers or edits; files dropped on an SSH terminal ask before replacing remote files.
  - Alt+1..9 go to programs in the terminal; punctuation shortcuts follow the keyboard layout.

## [0.9.2]

User-feedback release: Windows terminal mouse support, FTP transfer rework, session grouping and many terminal and file manager fixes.

- **Terminal**:
  - Mouse input now reaches WSL/TUI apps (herdr, vim, tmux, htop) on Windows 10: the installer ships Microsoft's ConPTY (`conpty.dll` + `OpenConsole.exe`).
  - Restart/reconnect keeps the scrollback instead of clearing the terminal; an ended pane restarts with Enter or R.
  - Windows-style Ctrl+C (copy when text is selected) / Ctrl+V option, on by default on Windows; middle-click paste.
  - Multi-line paste confirmation is skipped when the program uses bracketed paste (bash 5.1+, fish, zsh, vim, Claude Code).
  - Ctrl+mouse wheel changes the font size (up to 36).
  - Closing a live pane asks for confirmation; keyboard focus returns to the terminal after closing tabs.
  - Inside terminals Ctrl+1..9 go to the program; Ctrl+Alt+1..9 switch tabs.
  - Renamed tab titles survive session restore; an "All tabs" list appears when tabs overflow.
  - App shortcuts are customizable in Settings; the command palette has terminal actions (find, clear, reset, font size, rename tab, split, close pane).
- **Sessions**:
  - Multi-select (Ctrl/Shift), drag sessions onto group headers, bulk move/ungroup/delete, group rename/remove.
  - Nested groups with `/` (e.g. MobaXterm `Staging/DB`), and a name / recently-used sort option.
  - New in-app group picker replaces the browser drop-down.
  - Search matches regardless of Turkish dotted/dotless I (`linux` finds `LINUX`).
  - Quick connect accepts `host`, `host:port`, `ssh -p/-i/-l …` and saved profile names, and tries the SSH agent before asking for a password.
  - Duplicate opens the copy in the editor (saved passwords are not copied).
  - Deleting a jump host that is still in use no longer removes its saved password.
  - Snippet editor asks before Esc discards changes.
- **Import**:
  - MobaXterm sessions load automatically on Windows from `MobaXterm.ini` or the registry; passwords are decrypted only when the MobaXterm master password is entered.
  - ssh config `ProxyJump` links to imported or saved jump hosts (with a warning when it can't).
  - Clear messages when a source has no sessions or rows need a username; a failed password save no longer duplicates the profile on retry.
- **FTP**:
  - Passive data connections use the server's control address (fixes listings timing out behind NAT); network errors show their real cause.
  - Transfers run in the transfer queue on a separate connection: progress, cancel and retry, and browsing stays responsive.
  - Folder upload/download, overwrite/skip/newer-only per file, and `SITE CHMOD` permissions.
- **Files**:
  - Ctrl+F opens the filter from anywhere in the file manager.
  - Local delete moves items to the Recycle Bin/Trash (Shift+Delete deletes permanently).
  - Cut/copy/paste (Ctrl+X/C/V), inline rename (F2), drag-to-folder move in the local pane.
  - Panes return to their last folders after reconnect; sort order is remembered.
  - SFTP folder transfers apply the overwrite choice to every file; folder scanning shows progress.
- **Reliability**:
  - Restarting a session log right after stopping it no longer fails with "in use" when another process starts at the same time.

## [0.9.1]

Bug-fix and performance release: deep bug hunt fixes plus measured terminal, SSH and startup improvements.

- **Performance**:
  - Local terminal output is coalesced into fewer IPC messages (~190,000 → ~1,000 messages for 68 MB of output).
  - Ack-based flow control between xterm and the local PTY: fast output (e.g. `yes`) no longer drops data or grows the webview to gigabytes; `seq 1 2000000` renders ~4× faster.
  - SSH keystroke echo is sent immediately instead of waiting for the 8 ms batch timer.
  - ProxyJump sessions use 256 KiB packets on the jump connection (+55% throughput in local tests).
  - Non-English languages load on demand; startup JavaScript drops from 1.7 MB to 1.06 MB.
  - Fewer round trips per uploaded file (attributes set in one request, with fallback): ~12% faster small-file uploads on high-latency links.
  - Smaller per-file buffers and fewer resume-state writes for many small SFTP files.
- **SSH & Networking**:
  - Shell/PTY/subsystem requests now wait for the server's reply; a refused shell is reported instead of opening a dead tab.
  - Authentication steps have timeouts; a stalled server no longer hangs the connect dialog.
  - Early disconnects, closed tabs during authentication and concurrent reconnects of shared sessions are handled correctly.
  - Remote port forward stop keeps the tunnel record until the server confirms; cancel requests are time-limited.
  - Server stats polling retries after transient errors.
- **Terminal**:
  - Keystrokes are delivered in order (terminal writes no longer race on worker threads).
  - Automatic terminal replies and mouse input go only to the source terminal in Multi-Exec.
  - Resizes during terminal startup are no longer lost; hidden panes are excluded from Multi-Exec targets.
  - Serial port writer stops on close; session log files are locked against a second writer.
- **Files**:
  - SFTP resume verifies existing bytes before skipping or appending.
  - FTP transfers have progress-based timeouts and can be cancelled by closing the session.
  - Editor uploads detect truncated streams before replacing the target.
  - Local file operations no longer block the async runtime.
- **Security & Vault**:
  - Vault lock policy check and unlock happen under one lock.
  - All vault reads and writes are size-capped.
- **UI**:
  - Focus returns to the trigger after the layout picker and context menus close; pane shortcuts are ignored while a dialog is open.
  - The save-as-profile dialog closes with its tab.
  - The window is shown if tray setup fails at startup; the Linux tray host is re-checked on close.

## [0.9.0]

New protocols, proxy/certificate support, WinSCP import, and security/reliability hardening.

- **New Protocols & Connections**:
  - **FTP / FTPS / FTPES** file manager client with atomic `.xaxa-part` downloads, per-operation timeouts, NUL-byte text checks, and unencrypted protocol warnings.
  - **Telnet** terminal client with RFC 854/1143 option negotiation (`NAWS`, `TTYPE`, `SGA`, `ECHO`, `DONT`/`WONT` acknowledgements) and unencrypted protocol warnings.
  - **OpenSSH User Certificates** (`CertificateFile`) support in SSH profiles.
  - **HTTP CONNECT & SOCKS5 Proxy** support for SSH connections.
  - **WinSCP** (`WinSCP.ini`) session importer.
- **Security & Vault**:
  - Own synced vault merges (`vault::update`) now preserve `startup_command`, `tunnels`, and `forward_agent`, while untrusted `vault_import` files continue to strip them.
  - Rejected UNC paths in custom vault folder selection and pointer loading; removed unzeroized intermediate copy in `hex_encode`.
  - Removed `ssh_stats` from the locked-vault IPC allowlist.
  - Added Zip Slip / Tar Path Traversal checks before `ssh_remote_extract` and glob metacharacter escaping in `ssh_remote_find`.
  - Localized session log symlink refusal (`err.log.symlink`).
- **SSH, Forwarding & Platform**:
  - Added timeouts to remote port forwarding (`tcpip_forward` / `cancel_tcpip_forward`).
  - Improved Windows SSH agent named pipe handling (`ERROR_PIPE_BUSY` retry and fallback from non-pipe `SSH_AUTH_SOCK`).
  - Added macOS `RunEvent::Reopen` handler so windows hidden to tray restore when clicking the Dock icon.
- **Frontend & File Manager**:
  - Command Palette now requires two-step confirmation before broadcasting an auto-executing snippet while Multi-Exec is active.
  - Split-pane launcher filters to SSH profiles instead of attempting to open FTP/Telnet profiles over SSH.
  - Multiline paste confirmation modal blocks background global shortcuts; shared `AudioContext` with cooldown prevents bell storms.
  - Local file pane now supports right-click Rename/Delete and double-click open; FTP sessions hide unsupported folder uploads; RTL search highlight alignment fixed in `TextEditor`.
  - Fixed `Home` recent list formatting/icons for FTP/Telnet and updated `Ctrl+K / Ctrl+Shift+P` shortcut hint.
- **Docs, i18n & CI**:
  - Updated all 10 locales (`err.log.symlink`, `profile.unencryptedWarning`; removed unused keys), `README.md`, `SECURITY.md`, and `CONTRIBUTING.md`.
  - Added weekly scheduled security audit (`cron`) to CI and `cargo fmt --check` to release preflight.

## [0.8.0]

Full-codebase audit release: verified and fixed findings across the backend, frontend, i18n, tests and CI.

- **Security & Vault**:
  - Backend now rejects every non-essential IPC command while the vault is locked (central invoke guard), so file system, shell, SSH/SFTP and importer commands cannot run behind the lock screen.
  - "Remember on this device" unlock only works at app start; after a lock the master password is required again. Dialogs, the profile editor and pending connection prompts close on lock.
  - External sync merging now also works after keychain unlock and vault creation; a vault changed with a different password is never silently overwritten. A corrupt primary no longer replaces a good `.bak`.
  - Changing the vault folder copies first and then switches; returning to the default folder carries current data instead of opening a stale copy (the stale copy is kept aside).
  - TOTP URI validation (rejects HOTP / unsupported parameters), zeroized secrets in TOTP, key generation and importers, no panic on OS RNG failure, `~/.ssh` created with 0700, whitespace-only master passwords rejected.
  - `@revoked` entries in `~/.ssh/known_hosts` are honored; replacing a host key no longer deletes other hosts on a shared line.
- **SSH, Terminal & Serial**:
  - Serial writes no longer deadlock or block the UI; session log stop no longer blocks the async runtime; `known_hosts` is read asynchronously.
  - Agent forwarding is bounded with a timeout; wrong passwords are not retried via keyboard-interactive; timeouts on channel/exec/SFTP setup; graceful SSH disconnect on exit.
  - Linux tray detection is retried instead of being cached as unavailable; Unix PTY close no longer signals a reused PID; `/bin/sh` fallback when no shell is found.
  - Buffered early terminal output until `termId` is assigned so terminal capability queries (e.g. `fish` DA1) when opening multiple panes at once are never dropped and no longer stall on a blank screen.
- **SFTP, Local Files & Forwarding**:
  - Local delete/rename can no longer target the root through `..`; atomic, permission-preserving local text writes; Windows junction removal fixed.
  - Resumed transfers restart when the source changed; `.part` files are matched by connection and created with 0600; recursive chmod applies directory modes after traversal.
  - Review-mode external edits survive reconnects; uploads stream instead of buffering in RAM.
  - IPv6 `[::1]` forwards, dial timeout, SOCKS5 port 0 rejection, no arbitrary fallback routing, bounded listener task growth.
  - `ssh_config` `Match all`, `IdentityFile` `%` tokens and `Include` inside `Host`; MobaXterm ANSI/UTF-16 files, password precedence and master-password decryption; sturdier FileZilla/PuTTY/KiTTY import.
- **Frontend & UI**:
  - Fixed a race where cancelling one pane's connection could close another pane's live session; SFTP tabs follow auto-reconnects; update checks no longer break a downloaded update.
  - Fixed ProfileDialog keepalive crash, local file manager create/rename/delete dialogs, terminal focus stealing, multi-line paste confirmation bypass (Shift+Insert), Find-in-file scrolling/highlighting and word-wrap overlay drift.
  - `Ctrl+Shift+W` and the Command Palette respect the close-tab confirmation; global shortcuts no longer fire behind open dialogs; keyboard navigation in the sidebar and import tabs.
- **i18n**: Added missing error and import keys in all 10 languages, translated remaining English strings, moved hardcoded Rust messages to error keys, RTL isolation for sizes, removed unused keys. Vault reset text now accurately says the old vault is kept as an encrypted backup.
- **Quality & CI**: New unit and e2e tests (remote forwarding, remote-to-remote copy, remote find/archive/extract, `ssh-copy-id`, TOTP, vault folder move, notifications); `cargo fmt` check in CI; GitHub Actions pinned to commit SHAs with least-privilege permissions; pre-release tags are published as pre-releases; README brought up to date.

## [0.7.0]

- **Desktop OS Integration**:
  - Launch on system startup (`tauri-plugin-autostart`) and no-flash start minimized to system tray (`--autostart`, `--minimized`, `--tray`).
  - Automatic window size, position, and maximized state persistence (`tauri-plugin-window-state`).
  - Background silent signed update downloads (`autoDownloadUpdates`) and automatic external package-manager detection on non-AppImage Linux installs.
  - Privacy-first native OS notifications (`tauri-plugin-notification`) for background SSH disconnects, completed SFTP transfers, and rate-limited terminal bells.
- **Privacy-First Sync & Security**:
  - Custom Vault Folder support (`vault_location_get` / `vault_location_set`) for zero-cloud BYO sync via Syncthing, Nextcloud, iCloud, or Git, with automatic external-change merging on save.
  - Encrypted Vault TOTP (RFC 6238 SHA-1) 2FA secret storage & live code generation (`totp_set` / `totp_clear` / `totp_code`) with Base32 and `otpauth://` URI parsing.
  - Persistent SFTP resume across app restarts (`sftp-parts.json`) and automatic `~/.ssh/id_*` default key discovery (`ssh_default_keys`).
- **Performance & UX**:
  - SFTP 1 MiB transfer buffer for true multi-packet pipelining, 64 KiB local PTY read buffer, zero-reallocation SSH output flush, cached Linux D-Bus tray availability check, and `ContextMenu` decoupled from `file-manager`.
  - Full Local File Manager CRUD (`fs_mkdir`, `fs_rename`, `fs_remove`, `fs_read_text`, `fs_write_text`) with `/` filter shortcut, type-ahead jump, and fixed virtualized scroll-to-row.
  - Terminal `@xterm/addon-unicode11` wide emoji/CJK/Nerd Font support, configurable `lineHeight`, `screenReaderMode`, macOS `macOptionIsMeta`, visual/audible `bellStyle`, optional live tab close confirmation (`confirmCloseTab`), double-click/`F2` tab rename, persisted pane split ratios & zoom, and expanded Command Palette actions.
- **Quality & CI**:
  - Added `npm audit` and `cargo-deny` to `release.yml` preflight, fixed `e2e-ui` focus flake (`silindi-42`), localized remaining Rust error strings, and added unit tests for `shell_quote`, `keygen` pubkey validation, `fs_local` CRUD, RFC 6238 TOTP, `LayoutPicker`, and `launchItems`.

## [0.6.0]

- **Terminal & Pane Layouts**: Grid pane layouts (up to 3×3 and main+stack) with an interactive hover Layout Picker, smart pane hiding when switching to a smaller layout, and per-pane independent sources (open different local shells or SSH profiles in each pane).
- **Local Shells**: Automatic detection of WSL distributions, PowerShell 7 (`pwsh`), and Git Bash on Windows, plus a configurable Default Shell setting.
- **Branding & Theme**: New XAXA pink logo pack across desktop icons and favicon, Linux `.desktop` WM icon support, dark terminal panes & lock screen in Light mode, and WCAG AA (4.5:1) minimum contrast in the default light theme.
- **Reliability & Networking**:
  - Dedicated non-blocking writer thread and `spawn_blocking` launch for local PTYs so slow/sleeping processes never stall the async runtime.
  - SFTP uploads and remote-to-remote copies now preserve and rebind `.part` state across disconnects and pane reconnects (`transfer_rebind_conn`), preventing orphan `.part` files.
  - Automatic reconnection for pane-owned SSH connections, concurrent `connectProfile` deduplication, early `term-exit` race handling, and `dstConnId` cleanup in transfer queues.
  - Multi-hop `ProxyJump` password routing fix (outermost-first), OpenSSH-compatible `HostKeyAlgorithms` preference to prevent false algorithm-mismatch MITM warnings, accurate unsupported-auth error reporting, PTY `IUTF8` mode, `ExitSignal` handling, and `-R` remote forwarding concurrency cap.
- **Security & Data Integrity**:
  - Single-instance desktop lock (`tauri-plugin-single-instance`) prevents concurrent instances from overwriting vault changes or cleaning up active external edit sessions.
  - Vault import now strips `forward_agent` and respects `~/.ssh/known_hosts` to prevent host key overrides; vault unlock no longer falls back to stale `.bak` on format/payload version mismatches; vault reset preserves backups safely on rename failure.
  - External edit upload size-check without silent truncation, symlink refusal on session log creation, and pre-open regular-file check to avoid blocking on FIFOs/devices.
- **UI, UX, Accessibility & i18n**:
  - Built-in Text Editor remote conflict detection (`err.editor.conflict`) with Reload / Overwrite actions, plus `Shift+Tab` keyboard escape.
  - Virtualized File Manager list rendering & debounced filtering for large directories, plus focus restoration after path Enter and tab rename.
  - Tightened OSC 52 clipboard read to focused panes only, debounced `copyOnSelect`, improved `LayoutPicker` ARIA attributes, and live re-checking in `updates.checkNow()`.
  - Added 14 missing translation keys across all 10 locales (`ar`, `de`, `en`, `es`, `fr`, `id`, `pt-BR`, `ru`, `tr`, `zh-CN`) and an automated i18n key-existence test.

## [0.5.0]

- **SSH & Networking**: Multi-hop `ProxyJump` chaining (up to 5 hops with cycle detection), SSH Agent Forwarding (`-A`, strictly blocked on jump hops), configurable per-profile KeepAlive intervals, and SSH compression (`-C`).
- **SFTP**: Zero-disk streaming remote-to-remote SFTP copy (`sftp_remote_copy`), recursive `chmod -R` and `chown` (symlink-safe), and symlink inspection/creation (`sftp_readlink` / `sftp_symlink`).
- **Terminal & UX**: Privacy-first OSC 52 clipboard support (`off` / `write` / `readwrite`, default `off`), refined minimalist Lock Screen, macOS `Cmd+C/V/F` terminal shortcuts, `Ctrl+Shift+B` side-panel toggle, multiline paste focus trap, Command Palette focus restoration, and improved ARIA accessibility.
- **Performance**: Offloaded blocking crypto/disk/keychain commands to `spawn_blocking` + `tokio::time::sleep`, 8 ms SSH output batching, active-tab-only WebGL lifecycle (≤4 live contexts), `Intl` formatter caching, line-cached syntax highlighting with undo-preserving `Tab`, mtime-guarded external edit watcher & streaming uploads, and Rollup chunk splitting.
- **Security & Reliability**: Fixed host-key algorithm-switch MITM downgrade, hardened vault import `known_hosts` merge against hashed/case/wildcard injection, fixed PuTTY `.reg` UTF-8 slicing panic, guarded Windows `.cmd`/`.bat` editor launches, fixed SFTP disconnect pause/resume state machine, `-R` ephemeral port 0 race, loopback-only unauthenticated SOCKS5, and full cleanup on app exit & PTY close.
- **CI/CD & Packaging**: Added `CHANGELOG.md`-driven release notes, `cargo-deny`, pre-release verification gate, `SHA256SUMS.txt` & SLSA build provenance, faster cached CI & Docker E2E, NSIS Indonesian language support, and English Linux package metadata.

## [0.4.0]

- **Power-user features**: Profile color tags, favorites, startup commands, saved auto-start tunnels, serial port terminal, SSH key generator, FileZilla XML & MobaXterm importers, and optional OS keychain "Remember on this device" vault unlock.
- **UX & UI**: Categorized settings with search, Command Palette (`Ctrl+K` / `Ctrl+Shift+P`), fixed breadcrumb overflow in File Manager, responsive Port Forwarding & Home layouts, native top-layer `<dialog>` Command Palette, improved keyboard navigation & contrast.
- **Security & Reliability**: Eliminated Windows URL shell injection (`rundll32`), hardened vault import (`known_hosts` & auto-run stripping, KDF cap), bound saved secrets to profile host/port/user, UNC `key_path` rejection, hashed `known_hosts` (`|1|`) support, SFTP owner/permission preservation & atomic fallback, cooperative folder transfer cancellation, non-blocking session logging, and multi-exec isolation for newly opened tabs.
- **i18n**: Completed 116+ missing translations across all 8 non-TR/EN locales (`ar`, `de`, `es`, `fr`, `id`, `pt-BR`, `ru`, `zh-CN`) and proper pluralization across all 10 locales.

## [0.3.0]

- View local and remote files side by side in the SFTP file manager, drag and drop between them, and check the source and target before a transfer.
- Compare folders, browse both panes in sync, and bookmark your frequently used locations.
- Pause, resume and retry transfers, and reorder the queue. Adjust the number of concurrent transfers and the speed limits.
- If a file with the same name exists at the destination, choose to overwrite it, save under a new name, or resume a partial transfer.
- File deletion and permission changes run in the background.
- The terminal follows the app's light and dark theme. Right-click menus were added for the terminal and tabs.
- On Windows, an NSIS-based `setup.exe` replaced the MSI package in the installer.
