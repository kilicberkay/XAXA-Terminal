#!/usr/bin/env python3
"""Gecikmeli bağlantıda (delay_proxy.py) bağlan + `true` süresi: OpenSSH vs russh-bench.
Kullanım: rtt.py <sshd-dizini> <sshd-port> <vekil-port> <tek-yön-ms> <russh-bench> <çıktı.json> [tekrar]
"""
import json, os, statistics, subprocess, sys, time
d, sport, pport, owd, rb, out = sys.argv[1:7]
reps = int(sys.argv[7]) if len(sys.argv) > 7 else 5
here = os.path.dirname(os.path.abspath(__file__))
user = subprocess.check_output(["id", "-un"], text=True).strip()
px = subprocess.Popen([sys.executable, f"{here}/delay_proxy.py", pport, sport, owd], stdout=subprocess.PIPE, text=True)
px.stdout.readline()
KEX, C = "curve25519-sha256", "chacha20-poly1305@openssh.com"
def ssh():
    t = time.perf_counter()
    subprocess.run(["ssh", "-F", f"{d}/ssh_config", "-p", pport, "-o", f"HostKeyAlias=[127.0.0.1]:{sport}",
                    "-o", "BatchMode=yes", "-T", "-c", C, "-o", f"KexAlgorithms={KEX}", "bench", "true"],
                   check=True, stdin=subprocess.DEVNULL, capture_output=True)
    return {"total_ms": (time.perf_counter() - t) * 1e3}
def russh():
    o = subprocess.run([rb, "run", "127.0.0.1", pport, user, f"{d}/client_key", f"{d}/known_hosts", C, KEX,
                        "0", "0", "1", "true"], capture_output=True, text=True, check=True)
    return json.loads(o.stdout.split("\n")[0])
res = {"ssh": [], "russh": []}
try:
    for _ in range(reps):
        res["ssh"].append(ssh()); res["russh"].append(russh())
finally:
    px.kill()
summ = {}
for n, v in res.items():
    summ[n] = {k: statistics.median([r[k] for r in v]) for k in v[0]}
    print(f"RTT {2*float(owd):.0f} ms", n, {k: round(x, 1) for k, x in summ[n].items()})
json.dump({"one_way_ms": float(owd), "summary(medyan)": summ, "raw": res}, open(out, "w"), indent=1)
