#!/usr/bin/env python3
"""shell_reader boşaltma A/B: LEADING=0 (mevcut, her parça 8 ms bekler) / LEADING=1 (yama 03-1).
Etkileşimli: 40 kısa satır, 50 ms arayla (tuş yankısı benzeri). Toplu: PTY üzerinden büyük cat.
Kullanım: flush_ab.py <sshd-dizini> <port> <payload> <russh-bench> <çıktı.json> [tekrar]
"""
import json, os, statistics, subprocess, sys
d, port, payload, rb, out = sys.argv[1:6]
reps = int(sys.argv[6]) if len(sys.argv) > 6 else 5
user = subprocess.check_output(["id", "-un"], text=True).strip()
INTER = "sh -c 'i=0; while [ $i -lt 40 ]; do echo x; sleep 0.05; i=$((i+1)); done'"
def run(leading, cmd):
    a = [rb, "run", "127.0.0.1", port, user, f"{d}/client_key", f"{d}/known_hosts",
         "chacha20-poly1305@openssh.com", "curve25519-sha256", "1", "0", "1", cmd]
    o = subprocess.run(a, capture_output=True, text=True, check=True, env={**os.environ, "LEADING": leading})
    return json.loads(o.stdout.split("\n")[0])
res = {}
for _ in range(reps):
    for l in ("0", "1"):
        res.setdefault(f"interactive/LEADING={l}", []).append(run(l, INTER))
        res.setdefault(f"bulk-pty/LEADING={l}", []).append(run(l, f"cat {payload}"))
summ = {}
for n, v in res.items():
    s = {k: statistics.median([r[k] for r in v]) for k in ("delay_med_ms", "delay_max_ms", "mb_s", "chunks", "cpu_s")}
    s["mb_s_min"], s["mb_s_max"] = min(r["mb_s"] for r in v), max(r["mb_s"] for r in v)
    summ[n] = s
    print(n, {k: round(x, 2) for k, x in s.items()})
json.dump({"summary(medyan)": summ, "raw": res}, open(out, "w"), indent=1)
