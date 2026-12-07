#!/usr/bin/env python3
"""Decryption time of an encrypted OpenSSH key (bcrypt-pbkdf): russh-bench A/B binaries + ssh-keygen reference.
Usage: keyload.py <key> <passphrase> <out.json> <name=binary> [<name=binary> ...]
"""
import json, statistics, subprocess, sys, time
key, pw, out = sys.argv[1:4]
bins = dict(a.split("=", 1) for a in sys.argv[4:])
res = {n: [] for n in bins}
res["ssh-keygen -y"] = []
for _ in range(3):
    for n, b in bins.items():
        o = subprocess.run([b, "keyload", key, pw, "5"], capture_output=True, text=True, check=True)
        res[n] += [json.loads(l)["keyload_ms"] for l in o.stdout.split()]
    for _ in range(5):
        t = time.perf_counter()
        subprocess.run(["ssh-keygen", "-y", "-P", pw, "-f", key], capture_output=True, check=True)
        res["ssh-keygen -y"].append((time.perf_counter() - t) * 1e3)
summ = {n: {"median": statistics.median(v), "min": min(v), "max": max(v), "stdev": statistics.stdev(v), "n": len(v)} for n, v in res.items()}
for n, s in summ.items():
    print(f"{n:24s} med {s['median']:.1f} ms  min {s['min']:.1f}  max {s['max']:.1f}  sd {s['stdev']:.1f}")
json.dump({"summary": summ, "raw": res}, open(out, "w"), indent=1)
