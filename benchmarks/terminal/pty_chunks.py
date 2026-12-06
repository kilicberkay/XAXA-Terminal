#!/usr/bin/env python3
"""PTY master'dan 64 KiB tamponla okununca read() başına kaç bayt geldiğini ölçer
(local.rs okuyucusu ile aynı desen: okuma başına bir IPC mesajı).
Kullanım: pty_chunks.py 'seq 1 2000000'"""
import os, pty, sys, time, json, statistics

cmd = sys.argv[1] if len(sys.argv) > 1 else "seq 1 2000000"
pid, fd = pty.fork()
if pid == 0:
    os.execvp("sh", ["sh", "-c", cmd])
sizes = []
t0 = time.perf_counter()
while True:
    try:
        b = os.read(fd, 64 * 1024)
    except OSError:
        break
    if not b:
        break
    sizes.append(len(b))
dt = time.perf_counter() - t0
os.waitpid(pid, 0)
total = sum(sizes)
print(json.dumps({
    "cmd": cmd, "bytes": total, "reads": len(sizes), "secs": round(dt, 3),
    "mean_read": round(total / len(sizes)), "median_read": statistics.median(sizes),
    "max_read": max(sizes), "reads_lt_1024": sum(s < 1024 for s in sizes),
    "MBps": round(total / dt / 1e6, 1),
}))
