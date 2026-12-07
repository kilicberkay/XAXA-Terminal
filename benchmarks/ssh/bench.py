#!/usr/bin/env python3
"""Connect and transfer benchmark for the OpenSSH client and russh-bench (a copy of the XAXA path).
Usage: bench.py <sshd-dir> <port> <payload> <russh-bench binary> <out.json> [reps] [scenario-filter]
Scenarios run interleaved (ABAB); each run is a separate process. Wrap the timing call in flock.
"""
import json, os, statistics, subprocess, sys, time

d, port, payload, rb, out = sys.argv[1:6]
reps = int(sys.argv[6]) if len(sys.argv) > 6 else 5
filt = sys.argv[7] if len(sys.argv) > 7 else ""
user = os.environ.get("USER") or subprocess.check_output(["id", "-un"], text=True).strip()
KEX = "curve25519-sha256"
CIPHERS = ["chacha20-poly1305@openssh.com", "aes256-gcm@openssh.com"]


def ssh_run(cipher, tty, cmd, jump=False):
    a = ["ssh", "-F", f"{d}/ssh_config", "-o", "BatchMode=yes", "-c", cipher,
         "-o", f"KexAlgorithms={KEX}", "-o", "HostKeyAlgorithms=ssh-ed25519", "-tt" if tty else "-T"]
    if jump:
        a += ["-J", "bench"]  # ProxyJump: to the target through the same server
    a += ["bench", cmd]
    t0 = time.perf_counter()
    p = subprocess.Popen(a, stdout=subprocess.PIPE, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    first, n = None, 0
    while True:
        b = p.stdout.read1(1 << 20)
        if not b:
            break
        if first is None:
            first = time.perf_counter() - t0
        n += len(b)
    p.wait()
    total = time.perf_counter() - t0
    first = first or total
    return {"total_ms": total * 1e3, "first_byte_ms": first * 1e3, "bytes": n,
            "mb_s": n / 1e6 / (total - first) if n and total > first else 0, "exit": p.returncode}


def russh_run(cipher, tty, cmd, jump=False, env=None):
    a = [rb, "run", "127.0.0.1", port, user, f"{d}/client_key", f"{d}/known_hosts", cipher, KEX,
         "1" if tty else "0", "1" if jump else "0", "1", cmd]
    t0 = time.perf_counter()
    o = subprocess.run(a, capture_output=True, text=True, env={**os.environ, **(env or {})})
    wall = (time.perf_counter() - t0) * 1e3
    r = json.loads(o.stdout.strip().splitlines()[-1])
    r["proc_wall_ms"] = wall
    return r


scen = []
for c in CIPHERS:
    cs = c.split("-")[0][:6]
    scen += [
        (f"connect/ssh/{cs}", lambda c=c: ssh_run(c, False, "true")),
        (f"connect/russh/{cs}", lambda c=c: russh_run(c, False, "true")),
        (f"bulk-notty/ssh/{cs}", lambda c=c: ssh_run(c, False, f"cat {payload}")),
        (f"bulk-notty/russh/{cs}", lambda c=c: russh_run(c, False, f"cat {payload}")),
        (f"bulk-pty/ssh/{cs}", lambda c=c: ssh_run(c, True, f"cat {payload}")),
        (f"bulk-pty/russh/{cs}", lambda c=c: russh_run(c, True, f"cat {payload}")),
    ]
c = CIPHERS[0]
scen += [
    ("connect-jump/ssh/chacha", lambda: ssh_run(c, False, "true", jump=True)),
    ("connect-jump/russh/chacha", lambda: russh_run(c, False, "true", jump=True)),
    ("bulk-notty-jump/ssh/chacha", lambda: ssh_run(c, False, f"cat {payload}", jump=True)),
    ("bulk-notty-jump/russh/chacha", lambda: russh_run(c, False, f"cat {payload}", jump=True)),
]
scen = [s for s in scen if filt in s[0]]
res = {name: [] for name, _ in scen}
for i in range(reps):
    for name, fn in scen:
        res[name].append(fn())


def summ(v):
    return {"median": statistics.median(v), "min": min(v), "max": max(v),
            "stdev": statistics.stdev(v) if len(v) > 1 else 0.0, "n": len(v)}


summary = {}
for name, runs in res.items():
    key = "mb_s" if "bulk" in name else "total_ms"
    s = {key: summ([r[key] for r in runs])}
    if "russh" in name:
        for k in ("kex_ms", "auth_ms", "chan_ms", "first_byte_ms", "cpu_s"):
            s[k] = summ([r[k] for r in runs])
    else:
        s["first_byte_ms"] = summ([r["first_byte_ms"] for r in runs])
    summary[name] = s
    print(f"{name:32s} {key}: med {s[key]['median']:.1f}  min {s[key]['min']:.1f}  max {s[key]['max']:.1f}  sd {s[key]['stdev']:.1f}")
json.dump({"kex": KEX, "reps": reps, "summary": summary, "raw": res}, open(out, "w"), indent=1)
