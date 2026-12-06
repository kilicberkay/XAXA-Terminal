#!/usr/bin/env python3
"""russh Config A/B (WINDOW/MAXPKT/CHANBUF) toplu aktarımda, doğrudan ve ProxyJump. Dönüşümlü koşar.
Kullanım: cfg_ab.py <sshd-dizini> <port> <payload> <russh-bench> <çıktı.json> [tekrar] [direct|jump]
"""
import json, os, statistics, subprocess, sys
d, port, payload, rb, out = sys.argv[1:6]
reps = int(sys.argv[6]) if len(sys.argv) > 6 else 5
modes = {"direct": (False,), "jump": (True,)}.get(sys.argv[7] if len(sys.argv) > 7 else "", (False, True))
user = subprocess.check_output(["id", "-un"], text=True).strip()
VARIANTS = {
    "xaxa(16M/32K/100)": {},
    "russh-default-window(2M)": {"WINDOW": str(2 * 1024 * 1024)},
    "chanbuf=1024": {"CHANBUF": "1024"},
    "maxpkt=64K": {"MAXPKT": str(64 * 1024)},
    "maxpkt=256K": {"MAXPKT": str(256 * 1024)},
    "window2M+maxpkt256K": {"WINDOW": str(2 * 1024 * 1024), "MAXPKT": str(256 * 1024)},
    "patch03-2(outer maxpkt256K)": {"JUMP_MAXPKT": str(256 * 1024)},
    "outer maxpkt65535": {"JUMP_MAXPKT": "65535"},
}
only = os.environ.get("VARIANTS")  # virgülle ayrılmış alt küme
if only:
    VARIANTS = {k: v for k, v in VARIANTS.items() if k in only.split(",")}
def run(env, jump):
    a = [rb, "run", "127.0.0.1", port, user, f"{d}/client_key", f"{d}/known_hosts",
         "chacha20-poly1305@openssh.com", "curve25519-sha256", "0", "1" if jump else "0", "1", f"cat {payload}"]
    o = subprocess.run(a, capture_output=True, text=True, check=True, env={**os.environ, "SINK": "ipc", **env})
    return json.loads(o.stdout.split("\n")[0])
res = {}
for _ in range(reps):
    for n, env in VARIANTS.items():
        for jump in modes:
            res.setdefault(f"{'jump' if jump else 'direct'}/{n}", []).append(run(env, jump))
summ = {}
for n, v in res.items():
    m = [r["mb_s"] for r in v]
    summ[n] = {"mb_s_median": statistics.median(m), "min": min(m), "max": max(m), "stdev": statistics.stdev(m),
               "cpu_s_median": statistics.median([r["cpu_s"] for r in v])}
    print(f"{n:36s} MB/s med {summ[n]['mb_s_median']:.0f} min {min(m):.0f} max {max(m):.0f} cpu {summ[n]['cpu_s_median']:.2f}")
json.dump({"summary": summ, "raw": res}, open(out, "w"), indent=1)
