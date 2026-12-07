#!/usr/bin/env python3
"""PTY read chunk size distribution: the local.rs reader sends each read() result as a separate IPC message.
Usage: pty_chunks.py <bytes> [command...]  (default: head -c <bayt> /dev/zero | base64)"""
import os, pty, sys, json, statistics, time, select
args = sys.argv[1:]
coalesce = "--coalesce" in args  # 02-1.diff behavior: after the first chunk, collect for 8 ms / 64 KiB
args = [a for a in args if a != "--coalesce"]
n = int(args[0]) if args else 50_000_000
cmd = args[1:] or ["sh", "-c", f"head -c {n} /dev/zero | base64 -w 120"]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(cmd[0], cmd)
sizes = []
t0 = time.monotonic()
eof = False
while not eof:
    try:
        b = os.read(fd, 64 * 1024)  # same buffer as local.rs
    except OSError:
        break
    if not b:
        break
    msg = len(b)
    if coalesce:
        deadline = time.monotonic() + 0.008
        while msg < 64 * 1024:
            left = deadline - time.monotonic()
            if left <= 0 or not select.select([fd], [], [], left)[0]:
                break
            try:
                more = os.read(fd, 64 * 1024)
            except OSError:
                more = b""
            if not more:
                eof = True
                break
            msg += len(more)
    sizes.append(msg)
dt = time.monotonic() - t0
os.waitpid(pid, 0)
total = sum(sizes)
out = {"cmd": cmd, "coalesce": coalesce, "ipc_msgs": len(sizes), "bytes": total, "secs": round(dt, 3),
       "mean_chunk": round(total / len(sizes), 1), "median_chunk": statistics.median(sizes),
       "max_chunk": max(sizes), "reads_per_sec": round(len(sizes) / dt),
       "ssh_style_msgs_upper_bound": total // (64 * 1024) + int(dt / 0.008) + 1}
print(json.dumps(out))
