# Performance and resource usage

Measurements were taken on CachyOS Linux x86_64 with temporary per-process test data. Times were measured with the Python monotonic clock and peak memory with `getrusage(RUSAGE_CHILDREN)`. The timing includes the test process and the related Xvfb startup.

| Scenario | Baseline | Patched working copy |
| --- | --- | --- |
| Eight concurrent PTYs, 104 open/close cycles in total across 13 separate processes | 13/13, median 0.051 s, range 0.050–0.055 s, peak 51,860 KiB | 13/13, median 0.053 s, range 0.052–0.064 s, peak 52,052 KiB |
| About 2.9 MB of terminal output over in-process SSH | 3/3, median 3.480 s | 3/3, median 3.434 s |
| Concurrent SFTP transfers | 3/3, median 4.102 s | 3/3, median 4.084 s |

The PTY measurement does not measure memory or FD leaks in a single long-lived, consecutive Tauri process. In the SSH and SFTP runs, the shared peak memory was 131,592 KiB at baseline and 132,080 KiB after the patch. In repeated runs, OS load and build processes can affect timing. No speedup was concluded from these measurements.

In a real WebView session of the patched binary, nine local shells were opened at the same time. The output of a command sent through Multi-Exec was seen in nine separate xterm accessibility trees. This run includes no open/close stress or memory measurement.

In a separate WebView session with the binary of the last DEB build, a loop of 100 consecutive local tab open and close cycles completed in 17.49 seconds. In each cycle it was checked that the tab and the xterm element were created and removed. There is no baseline WebView comparison and no long-process memory measurement.

SFTP resume now verifies the partial file by reading the prefix that matches the source. A healthy part resumes without being rewritten, but the verification may require an extra read over the connection. A complete target is skipped only when its content also matches. The earlier speed measurements do not measure the cost of this extra read.

For PERF-01, the PTY reader lifetime of the background process that holds the slave side after the main shell exits should be measured. For PERF-02, the IPC and xterm queues should be monitored together. Long-session CPU/memory, 100 consecutive SSH reconnect cycles and the user-visible vault unlock time are still open.
