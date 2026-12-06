#!/usr/bin/env python3
"""vault.rs `update` diskte iki write_atomic yapar (yedek + ana): her biri yaz+fsync+rename+klasör fsync.
Bu betik aynı dizi sistem çağrısının süresini ölçer (tokio işçisinin ne kadar bloklandığına alt sınır).
Kullanım: fsync_cost.py <hedef_klasör> [boyut_bayt] [tekrar]"""
import os, sys, time, json, statistics, uuid
d = sys.argv[1]; size = int(sys.argv[2]) if len(sys.argv) > 2 else 64 * 1024; n = int(sys.argv[3]) if len(sys.argv) > 3 else 30
os.makedirs(d, exist_ok=True)
data = os.urandom(size)
def write_atomic(path):
    tmp = os.path.join(d, f".{uuid.uuid4()}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    os.write(fd, data); os.fsync(fd); os.close(fd)
    os.rename(tmp, path)
    dfd = os.open(d, os.O_RDONLY); os.fsync(dfd); os.close(dfd)
ms = []
for _ in range(n):
    t = time.perf_counter()
    write_atomic(os.path.join(d, "vault.xaxa.bak"))
    write_atomic(os.path.join(d, "vault.xaxa"))
    ms.append((time.perf_counter() - t) * 1000)
for f in ("vault.xaxa", "vault.xaxa.bak"):
    os.remove(os.path.join(d, f))
os.rmdir(d)
print(json.dumps({"size": size, "n": n, "median_ms": round(statistics.median(ms), 2), "min_ms": round(min(ms), 2),
                  "max_ms": round(max(ms), 2), "stdev_ms": round(statistics.stdev(ms), 2)}))
