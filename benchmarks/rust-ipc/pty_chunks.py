#!/usr/bin/env python3
"""Assuming the local PTY reader (local.rs) produces one IPC message per read(),
it measures the message count and size distribution; it also simulates how many messages the
8 ms / 64 KiB coalescing in the SSH reader would produce on the same stream. Usage: pty_chunks.py <MB> [command...]"""
import json, os, pty, statistics, sys, time

mb = int(sys.argv[1]) if len(sys.argv) > 1 else 50
cmd = sys.argv[2:] or ["sh", "-c", f"head -c {mb * 1024 * 1024} /dev/zero | tr '\\0' 'a' | fold -w 120"]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(cmd[0], cmd)
sizes, stamps = [], []
t0 = time.perf_counter()
while True:
    try:
        b = os.read(fd, 64 * 1024)  # local.rs: buf = 64 KiB
    except OSError:
        break
    if not b:
        break
    sizes.append(len(b))
    stamps.append(time.perf_counter())
os.waitpid(pid, 0)
dt = time.perf_counter() - t0

# ssh.rs shell_reader: send when 64 KiB is full or 8 ms after the first byte
coalesced, buf, deadline = 0, 0, None
for n, t in zip(sizes, stamps):
    if deadline is not None and t >= deadline:
        coalesced += 1; buf = 0; deadline = None
    buf += n
    if buf >= 64 * 1024:
        coalesced += 1; buf = 0; deadline = None
    elif deadline is None:
        deadline = t + 0.008
if buf:
    coalesced += 1
total = sum(sizes)
print(json.dumps({
    "bytes": total, "seconds": round(dt, 3), "reads": len(sizes),
    "read_size_median": statistics.median(sizes), "read_size_max": max(sizes),
    "reads_ge_1024_via_fetch": sum(1 for s in sizes if s >= 1024),
    "coalesced_8ms_64k_messages": coalesced,
    "reduction_x": round(len(sizes) / max(coalesced, 1), 1),
}))
