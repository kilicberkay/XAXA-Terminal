# File transfer comparison with FileZilla and OpenSSH

Details and raw data: [`benchmarks/findings/04-transfer.md`](../../benchmarks/findings/04-transfer.md), `benchmarks/results/04/`.

## Why FileZilla was not measured automatically

> **Update (December 2026):** FileZilla 3.70.0-beta1 moved its SFTP engine from the PuTTY-based `fzsftp` to its own `fzssh` library, and 3.72 sizes the read queue dynamically ([FileZilla Pro version history](https://filezillapro.com/filezilla-pro-version-history/)). The `fzsftp` / psftp / 32 KiB statements below describe FileZilla before 3.70 and need a new measurement before they are used again.


FileZilla 3.72.1 is installed on the machine. However:

- Its UI cannot be scripted reliably under Wayland.
- The SFTP engine (`fzssh` since 3.70) cannot be run on its own from the command line.

So **no FileZilla number was measured or estimated.** Procedure for a manual measurement: [`benchmarks/filezilla/PROCEDURE.md`](../../benchmarks/filezilla/PROCEDURE.md). The procedure uses:

- the same local server and the same data set as the XAXA measurement;
- SHA-256 verification;
- a separate `XDG_CONFIG_HOME` and a separate ssh-agent, so the user's FileZilla settings are left alone.

The competitor that was measured is **OpenSSH `sftp -b`**. The "Competitor" column in the tables is OpenSSH, not FileZilla. Before 3.70, FileZilla's SFTP engine was based on PuTTY `psftp` and assumed 32 KiB blocks ([competitor analysis](COMPETITOR_ANALYSIS.md), class [2]/[5]); since 3.70 it uses its own `fzssh` library, so that figure is historical and does not describe FileZilla 3.70+.

## Method

- **Server:** Local OpenSSH 10.6p2 `sshd` in user mode. Cipher chacha20-poly1305, no compression.
- **XAXA side:** The real `sftp_upload`/`sftp_download` commands, with the release profile (`patches/04-0-bench-harness.diff`).
- **OpenSSH side:** A single ControlMaster connection was used. Channel open time was measured separately and subtracted from the result.
- **Latency:** 20 ms RTT, added with a Python TCP proxy that needs no root.
- **Runs:** The tools alternated, under a lock. Local measurements used 5 rounds, latency measurements 3 rounds; the tables show medians.
- **Verification:** All 563 transfers were verified with SHA-256.

## Results

| Metric | XAXA v0.9.0 | XAXA 0.9.1 | Competitor (OpenSSH sftp) | Verification |
| --- | --- | --- | --- | --- |
| Upload of 1000 small files, 20 ms RTT | 28.01 s | 24.54 s (−12.4%) | 62.86 s | SHA-256, 3 rounds |
| Upload of 100 small files, 20 ms RTT | 2.870 s | 2.521 s (−12.2%) | 6.361 s | same |
| Folder tree upload (82 files), 20 ms RTT | 3.078 s | 2.784 s (−9.6%) | 6.634 s | same |
| Download of 1000 small files, 20 ms RTT | 14.51 s | 14.50 s | 83.97 s | same |
| 100 MiB download, 20 ms RTT | 243 MiB/s | same | 79 MiB/s | same |
| 100 MiB upload, 20 ms RTT | 64 MiB/s | same | 81 MiB/s | same |
| 100 MiB download, local | 605 MiB/s | same | 746 MiB/s | 5 rounds |
| 100 MiB upload, local | 570 MiB/s | same | 612 MiB/s | 5 rounds |
| Download of 1000 small files, local (btrfs target) | 0.374 s | same | 0.308 s | 5 rounds |
| Upload of 1000 small files, local | 192 ms | 185 ms (within noise) | 214 ms | 5 rounds |
| FTP / FTPS | not measured | not measured | — | no local FTP server |
| FileZilla | — | — | not measured | manual procedure ready |

## Done in 0.9.1

**Combined SETSTAT.** In a small-file upload, each file made 8 round trips to the server. Two of them were separate attribute requests (permissions, time). Permissions, owner and time are now sent in one request. If the server rejects the combined request, the old separate requests are tried.

- Code: `sftp.rs` `set_part_attrs`.
- Test: `sftp_upload_sets_attrs_even_when_combined_setstat_is_rejected`. Red without the fallback path, green with the fix.

## Not changed, and why

- **Large file upload on a high-latency link is 21% slower than OpenSSH.**
  - In-flight data is limited to 8 × 256 KiB and runs into the server's channel window.
  - 16 concurrent writes give 76.6 MiB/s in this scenario; but locally they raise a 10 MiB upload from 39 ms to 81 ms. The source of that ~40 ms wait was not found.
  - So it was not applied (`patches/04-2-upload-window.diff`, experimental).
- **Per-file `fsync` in small-file download.** It adds ~0.18 s over 1000 files on btrfs. Kept because it prevents half-written files after a crash.
- **Single stream locally is 7–19% slower than OpenSSH.**
  - XAXA uses ~91% of one core at that point; encryption and copying happen in the same process.
  - The difference only shows on links above 600 MiB/s.
- **Strengths were kept.** Download on a high-latency link is 3.1× OpenSSH, and 2.2–5.8× faster for small files. The two structures that provide this were left alone:
  - a 32-request read pipeline;
  - 6 parallel workers on folders.

## FTP notes (not measured, from the code)

- The session lock is held for the whole transfer; listing on the same connection waits.
- No folder transfer and no resume.
- No `fsync` on download.
- The temporary file is opened with `File::create`.

Codex's FILE-02 fix added a timeout and cancel-on-close to FTP transfers.

## Not measured

- 1 GiB files (`/tmp` filled up during measurement)
- FTP/FTPS
- FileZilla
- real WAN
- parallel queue (`transferParallel` > 1)
- server-side CPU
