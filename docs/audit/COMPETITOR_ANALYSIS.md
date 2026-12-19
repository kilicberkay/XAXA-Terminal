# Competitor analysis

Classification: **[1]** measured locally, **[2]** official documentation or source code, **[3]** third-party measurement, **[4]** architectural inference, **[5]** could not be verified. Only class [1] can be used as a controlled comparison.

## Locally measured comparisons [1]

| Scenario | XAXA | Competitor | Environment |
| --- | --- | --- | --- |
| SSH connect + `true` | 39 ms (russh path) | OpenSSH 85–126 ms | Local sshd, same algorithms, 5 runs |
| SSH connect + `true`, ProxyJump | 62 ms | OpenSSH 157 ms | Same |
| SSH 200 MB, no PTY, aes256-gcm | 2,090 MB/s | OpenSSH 1,333 MB/s | Same |
| SSH 200 MB, ProxyJump | 0.9.0: 386–417 MB/s; 0.9.1: 608 MB/s (median) | OpenSSH 572 MB/s | Same; the 0.9.1 value uses the 256 KiB hop packet |
| Local terminal `yes \| head -c 200M` | 0.9.0: did not finish; 0.9.1: 32–34 s | alacritty 20.9 s, konsole 29.4 s | Xvfb; competitors use the shell's own `time`, the definition is not identical |
| Local terminal `seq 1 2000000` | 0.9.0: 4.2 s; 0.9.1: 0.95 s | alacritty 0.45–0.53 s, konsole ~0.69 s | Same caveat |
| SFTP | [FileZilla comparison](FILEZILLA_COMPARISON.md) | | |

SSH measurements were taken with an exact copy of the `ssh.rs` path (`benchmarks/ssh/russh-bench`), because the command functions need an `AppHandle`. Details: [`benchmarks/findings/03-ssh.md`](../../benchmarks/findings/03-ssh.md), [`05-terminal.md`](../../benchmarks/findings/05-terminal.md).

## Web research (agent 11)

> **Update (December 2026):** FileZilla 3.70.0-beta1 moved its SFTP engine from the PuTTY-based `fzsftp` to its own `fzssh` library, and 3.72 sizes the read queue dynamically ([FileZilla Pro version history](https://filezillapro.com/filezilla-pro-version-history/)). The `fzsftp` / psftp / 32 KiB statements below describe FileZilla before 3.70 and need a new measurement before they are used again.


Method: web reading only (WebFetch/WebSearch). No local measurement. Quotes from source code passed through the summary of WebFetch's small model, so they are "summaries", not "verbatim quotes"; critical numbers (OpenSSH, PuTTY, Alacritty, xterm.js, kitty) were pulled from the raw file.

Classes: **[2]** official documentation/source code, **[3]** third-party benchmark/forum measurement, **[4]** architectural inference, **[5]** could not be verified.
License note: GPL/AGPL code is not copied; only ideas and numbers are referenced. No code copying is recommended.

## 1. SFTP request pipelining: concrete numbers (the most valuable section)

| Client | Outstanding requests | Chunk (block) | Source | Class |
|---|---|---|---|---|
| OpenSSH `sftp` | **64** (`-R`, `DEFAULT_NUM_REQUESTS`); on download the window starts at 1, grows by 1 on each DATA reply, stops at 64 | **32768 B** (`-B`, `DEFAULT_COPY_BUFLEN`); if the server advertises `limits@openssh.com`, `min(limits.read_length, SFTP_MAX_MSG_LENGTH-1024)`; 20480 B cap on a v0 server; `buflen` shrinks on a short read | https://raw.githubusercontent.com/openssh/openssh-portable/master/sftp-client.c , https://man.openbsd.org/sftp | [2] |
| PuTTY `psftp`/`pscp` | byte-based window: `req_maxsize = 1048576` (1 MiB in flight) => with 32 KiB blocks ≈ **32 requests** | `rr->len = 32768` | https://raw.githubusercontent.com/github/putty/master/sftp.c (summary) | [2] |
| FileZilla `fzsftp` (≤ 3.69; `fzssh` since 3.70) | **Historical, pre-3.70:** based on psftp (man: "based on the psftp component of PuTTY"); maintainer: short-buffer detection is identical to PSFTP; the client assumes a fixed 32 KB buffer. The exact window count **could not be verified** (source tree not reachable). A 32x32 KiB figure can be inferred from the PuTTY logic above, but FileZilla's patch may differ. 3.70.0-beta1 replaced `fzsftp` with `fzssh`, which sizes the read queue dynamically. | 32 KB (pre-3.70) | https://man.archlinux.org/man/fzsftp.1.en , https://trac.filezilla-project.org/ticket/12102 (403, search summary) , https://putty.cs.utah.edu/wishlist/fxp-short-reads.html , https://filezillapro.com/filezilla-pro-version-history/ | [2] (origin) / [5] (number) |
| WinSCP | `SftpDownloadQueue` default **32** (current version; formerly 4); a separate setting for the upload queue; "Optimize connection buffer size" (`SendBuf`) is on by default, recommended 262144 | could not be verified from documentation | https://www.winscp.net/forum/viewtopic.php?p=88719 (reply from developer Martin), https://winscp.net/eng/docs/rawsettings (SendBuf=262144) | [3] (forum; the official documentation has no queue length) |
| Other SFTP libraries (reference) | SecureBlackbox `PipelineLength` default 32; Devart 32; EnterpriseDT `SSHMaxQueuedReadRequests` 32 | - | https://docs.devart.com/sbridge/tscsftpclient_pipelinelength.htm | [2] |

Additional findings
- WinSCP forum measurement (single user, v6.3.6, high-latency link): download queue 10 -> 1.1 MB/s; 50 -> 5.8; 100 -> 9.2; 1000 -> 11.3; 1500 -> 12.6; 5000 -> 1.6 MB/s (collapse at an excessive value). In the same thread OpenSSH sftp got 6 MB/s and FileZilla 11.5 MiB/s. A single measurement with uncontrolled conditions: it shows the direction, do not trust the absolute number. [3] https://www.winscp.net/forum/viewtopic.php?p=88719
- The same thread has reports such as 0.55->2.8, 0.3->10.9, 0.75->35 MB/s "after turning off connection buffer optimization"; they conflict from user to user. [3]
- PuTTY explains SFTP slowness by "an acknowledgement for every block" and names queuing multiple blocks as the fix. [2] https://putty.cs.utah.edu/wishlist/sftp-slow.html
- Queue depth alone is not enough: the SSH channel window must also cover the bandwidth-delay product (BDP). The PuTTY wishlist notes the fixed 16k window problem. [2] https://putty.cs.utah.edu/wishlist/flow-control.html
- The russh `client::Config` fields (`window_size`, `maximum_packet_size`, `channel_buffer_size`) are documented, but the default values are not on the docs.rs page; in XAXA the actual value must be read from the `Config::default()` source. [5] https://docs.rs/russh/latest/russh/client/struct.Config.html

## 2. Terminal output batching / render strategies

| Project | Strategy | Numbers | Source | Class |
|---|---|---|---|---|
| **Alacritty** | PTY reading on a separate thread; if the terminal lock cannot be taken it keeps reading and accumulates; while locked it reads at most 64 KiB and lets go (so rendering does not starve); sends `Wakeup` only if `processed>0`; no redraw inside a synchronized update (DECSET 2026) | `READ_BUFFER_SIZE = 0x10_0000` (1 MiB), `MAX_LOCKED_READ = u16::MAX` (65535) | https://raw.githubusercontent.com/alacritty/alacritty/master/alacritty_terminal/src/event_loop.rs | [2] |
| **kitty** | interaction with the child program on a separate thread; VT parsing with SIMD; glyphs cached on the GPU. Drawing is delayed by `repaint_delay` and input by `input_delay` and merged; the delay applies to under 1 KB of pending data, not when the buffer is nearly full | `repaint_delay=10 ms` (~100 FPS), `input_delay=3 ms`, `sync_to_monitor=yes`. Its own claim: 134.55 MB/s (next ~62), measured with rendering off | https://sw.kovidgoyal.net/kitty/conf/ , https://sw.kovidgoyal.net/kitty/performance/ | [2] (defaults) / [3]-like vendor benchmark (its own) |
| **Ghostty** | separate render, IO-write and read threads; the whole slice read is parsed with a single lock via `nextSlice`, a render request is queued (not per byte); rendering is triggered by an `xev.Async` wakeup, wakeups coalesce; resize is coalesced at 25 ms; frames are skipped on an invisible surface | resize coalescing 25 ms, `sync_reset_ms=1000`, cursor 600 ms. The "64 KiB x 4 buffers, 3 ms gather budget" summarized from Exec.zig **could not be verified** (the summary is unreliable). | https://raw.githubusercontent.com/ghostty-org/ghostty/main/src/termio/Termio.zig , .../renderer/Thread.zig , .../termio/Thread.zig | [2] / [5] (gather detail) |
| **WezTerm** | GPU (OpenGL by default; WebGpu selectable; software fallback), `max_fps` defaults to 60, on Wayland compositor frame info is used | 60 fps | https://wezterm.org/config/lua/config/max_fps.html , .../front_end.html | [2] |
| **Warp** | Rust, its own UI framework; ~200 lines of shaders that draw only rectangles/images/glyphs; Alacritty grid code forked, a separate grid per command; claim: 144+ FPS, average 1.9 ms redraw | - | https://www.warp.dev/blog/how-warp-works | [2] (vendor claim) |
| **Tabby** | xterm.js; "FlowControl": attaches a callback every ~128K characters, blocks writing if pending callbacks >10, unblocks at <5; the WebGL addon is a separate class, at most 3 recovery attempts on context loss, then the DOM renderer | `bytesThreshold=131072`, high 10, low 5 | https://raw.githubusercontent.com/Eugeny/tabby/master/tabby-terminal/src/frontends/xtermFrontend.ts (summary) | [2] (summary) |
| **xterm.js (official guide)** | write buffer fixed at 50 MB, data beyond it is discarded; the `write(data, cb)` callback fires when the chunk is processed; time-sliced processing (<16 ms per frame); recommended HIGH=100000/LOW=10000 bytes or CALLBACK_BYTE_LIMIT=100000, HIGH=5/LOW=2; HIGH should stay ≤ ~500K (Ctrl-C responsiveness) | see left | https://xtermjs.org/docs/guides/flowcontrol/ | [2] |

Note: Warp and Alacritty/Kitty/Ghostty are native GPU, while XAXA is xterm.js inside WebKitGTK; a direct number comparison is meaningless. What is comparable here is the **control-flow pattern** (separation of read/parse/draw, backpressure, per-frame batching).

## 3. Each competitor: stack, sessions, concurrency, transfer, startup, maintenance

| Product | Stack / render | Session management | Concurrency | File transfer | Startup / maintenance | License | Source, class |
|---|---|---|---|---|---|---|---|
| FileZilla | C++, wxWidgets, libfilezilla; SFTP ran in a **separate process** (`fzsftp`, based on PuTTY psftp, "non-blocking communication with SFTP process") up to 3.69; since 3.70 it uses its own `fzssh` library ([version history](https://filezillapro.com/filezilla-pro-version-history/)) | Site manager | Default concurrent count per transfer is 2 (range 1-10); per-site/direction limits | See §1 (pre-3.70 figures; 3.72 sizes the read queue dynamically) | Pre-3.70 process isolation eased maintenance but depended on a PuTTY fork; 3.70 moved SFTP to `fzssh` | GPL (not verified in documentation) [5] | https://man.archlinux.org/man/fzsftp.1.en ; https://forum.filezilla-project.org/viewtopic.php?p=170098 [2/3] ; internal thread model [5] |
| WinSCP | Native Windows (also has a .NET library); uses PuTTY code | Site, session, background transfer | Background transfer: a "maximum concurrent transfers" setting (its default number is not in the documentation [5]); in large batches "multiple connections for a single transfer" (new connections are opened) | SFTP queue 32 [3], SendBuf | Tied to Windows | GPLv3 (not verified in documentation) [5] | https://winscp.net/eng/docs/ui_pref_background [2] |
| PuTTY/psftp | C, single-threaded, event-loop-like | none (single session) | single | see §1 | small, very mature | MIT [5] | https://putty.cs.utah.edu/wishlist/sftp-slow.html |
| OpenSSH sftp | C, single session, single thread | none | single; pipelining hides network latency | see §1 | mature | BSD [5] | man.openbsd.org/sftp [2] |
| MobaXterm | closed source; embedded X.org X server, SFTP browser opens automatically in the sidebar, multi-exec | saved sessions in the sidebar | no detail [5] | drag-and-drop SFTP | closed | Commercial | https://mobaxterm.mobatek.net/features.html [2] |
| Termius | Third-party scan: Electron (v21.4.4, beta) [3, low reliability]; no officially published architecture | Vault + end-to-end encrypted sync (key derived from a password on the client), "offline-first", TLS 1.2 | [5] | [5] | Electron => high memory; the vault/sync model is similar to XAXA | Commercial | https://termius.com/security [2]; https://desktopinsights.com/apps/termius [3] |
| Tabby | Electron + Angular + TypeScript + Webpack, plugin = Angular NgModule, xterm.js (+WebGL) | Connection manager, jump host, X11, agent forwarding | Node single thread + xterm FlowControl | No built-in SFTP (Zmodem; `sftp-tab` plugin) | The plugin structure brings a maintenance burden; the SSH library could not be verified from package.json [5] | MIT | https://github.com/Eugeny/tabby ; HACKING.md [2] |
| Ghostty | Zig core (libghostty), GTK4 (Linux)/SwiftUI (macOS) | tabs/splits | read + IO-write + render on separate threads | none | fast native startup | MIT | https://ghostty.org/docs/about [2] |
| Alacritty | Rust, OpenGL, vte; deliberately no tabs/splits | none | PTY thread + render | none | minimal maintenance surface | Apache-2.0 | README, Cargo.toml [2] |
| WezTerm | Rust, OpenGL/WebGpu, mux server; SSH domains via libssh2, remote mux, TLS domain reconnects | domain (local/unix/ssh/tls) + tabs/splits | mux is separate; GUI client | none | broad features = broad maintenance | MIT | https://wezterm.org/multiplexing.html [2] |
| kitty | C + Python, OpenGL | tabs/windows/kittens | child interaction on a separate thread | `kitten transfer` (not verified) [5] | - | GPLv3 | kitty docs [2] |
| Warp | Rust, Metal/custom UI framework, cloud account | blocks | - | none | closed/cloud dependent | Commercial (not in documentation [5]) | warp.dev blog [2] |
| Royal TS | not verified to be mostly .NET [5]; components: Rebex.net, PuTTY (SSH), FreeRDP, TightVNC | document-based (portable, sharing/cloud sync, no SQL needed), credential object + folder inheritance, dynamic credentials | - | FTP/SFTP/SCP connection type | Lite: 10 connections | Commercial | https://www.royalapps.com/ts/win/features [2] |

## 4. Concrete lessons for XAXA (in priority order)

1. **Check whether XAXA has SFTP read/write pipelining; if not, it is the highest-yield work.** Reference: OpenSSH 64 requests x 32 KiB (≈ 2 MiB in flight, slow start: a window growing from 1), PuTTY ≈ 1 MiB of data in flight, WinSCP 32 requests. A starting point for XAXA is 32-64 requests x 32 KiB; if the server advertises `limits@openssh.com`, derive the block size from it (OpenSSH pattern, [2]). Expected effect is linear at high RTT (up to the BDP); small on local/LAN. Not measured.
2. **An excessively deep queue hurts** (single WinSCP measurement: drop to 1.6 MB/s at 5000 [3]): set an upper bound (e.g. 64-128) and account for the server's `max_open_handles`/memory limits.
3. **The SSH channel window must be ≥ BDP.** Pipelining is useless if the channel window is small. Read the russh `window_size`/`maximum_packet_size` defaults from the code [5]; this research could not supply the value.
4. **Backpressure and per-frame batching on the terminal path:** (a) On the Rust side, merge PTY/SSH output into a single message (kitty: delay under a 1 KB threshold, 3 ms/10 ms; Alacritty: ≤64 KiB while holding the lock, then release). (b) On the frontend, one `xterm.write` per `requestAnimationFrame` (or like Tabby, a callback counter at ~128K: high 10 / low 5; xterm's official recommendation HIGH 100000 / LOW 10000 bytes, ≤500K). (c) Backpressure must move to the Rust side (stop/resume PTY reading), otherwise data is **discarded** once xterm's 50 MB buffer is exceeded [2]. Whether XAXA's current path does this was not measured within agent 11's scope: code reading is with the other agents.
5. **Awareness of synchronized updates (DECSET 2026)**: Alacritty sends no Wakeup inside a synchronized block. If xterm.js 5.x supports it, no extra work is needed; verify the support [5].
6. **Resize coalescing (Ghostty 25 ms)**: while the window is being dragged, throttle PTY resize + xterm fit calls to 25 ms. Low priority, only during dragging.
7. **WebGL context-loss recovery (Tabby: ≤3 attempts, then the DOM renderer)**: a fallback pattern if WebGL is unstable in WebKitGTK; XAXA's current renderer choice is another agent's area.
8. **Concurrent transfers**: FileZilla defaults to 2 (1-10), WinSCP opens a new connection for background transfers, per-server session limit errors are reported (an anecdote on the FileZilla forum where 8 gave errors [3]). For XAXA a default of 2-3 parallel transfers plus a separate SFTP subchannel for a single transfer is suggested; document the `MaxSessions`/`MaxStartups` limits.
9. **Process isolation**: Before 3.70, FileZilla ran SFTP in a separate process (`fzsftp`, crash isolation, [2]); 3.70 replaced it with the in-process `fzssh` library. XAXA already uses tokio tasks, so if crash isolation is needed (a panic=abort setting), accept this knowingly. [4]
10. **Startup strategy**: Tauri (WebKitGTK) is smaller than the competing Electron apps (Tabby, Termius); it cannot compete with native GPU terminals (Ghostty/Alacritty/kitty). Honest positioning: integrated SSH+SFTP+vault. A startup time comparison was **not measured** in this research and no source was found [5].

## 5. Could not be verified (explicitly)
- pre-3.70 `fzsftp`'s exact outstanding request count and block size (source tree not reachable; trac 403). FileZilla 3.70+ uses `fzssh`, so these figures need a new measurement there.
- WinSCP upload queue and block size defaults are not in the official documentation.
- Licenses of WinSCP/FileZilla/PuTTY/OpenSSH/Royal TS/Warp: not read from documentation in this session (Tabby MIT, Alacritty Apache-2.0, WezTerm MIT, Ghostty MIT, kitty GPLv3 were read).
- Ghostty `Exec.zig` details (gather thread counts): the summary is contradictory, do not use it.
- Termius/MobaXterm internal architecture: no published documentation; the Electron information comes from a third-party scan.
- None of the numbers are local XAXA measurements; their effect on XAXA must be measured separately.
