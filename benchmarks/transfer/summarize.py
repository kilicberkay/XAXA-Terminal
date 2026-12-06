#!/usr/bin/env python3
"""jsonl ölçümlerini (tool, case, dir) başına özetler: medyan/min/max/stdev süre, medyan MiB/s ve CPU.
Kullanım: summarize.py a.jsonl [b.jsonl ...] [--csv out.csv]
OpenSSH kayıtlarında `secs_net` (bağlantı süresi çıkarılmış) varsa o kullanılır ve sütun 'net' diye işaretlenir.
"""
import json, statistics as st, sys

args = sys.argv[1:]
csv = None
if "--csv" in args:
    i = args.index("--csv"); csv = args[i + 1]; del args[i:i + 2]
rows = {}
for p in args:
    for l in open(p):
        r = json.loads(l)
        assert r["sha256_ok"], r
        rows.setdefault((r["tool"], r["case"], r["dir"]), []).append(r)
out = ["tool,case,dir,n,files,bytes,secs_median,secs_min,secs_max,secs_stdev,mib_s_median,cpu_median,net"]
for (tool, case, d), rs in sorted(rows.items(), key=lambda kv: (kv[0][1], kv[0][2], kv[0][0])):
    net = "secs_net" in rs[0]
    secs = [r["secs_net"] if net else r["secs"] for r in rs]
    med = st.median(secs)
    out.append(",".join(map(str, [tool, case, d, len(rs), rs[0]["files"], rs[0]["bytes"], f"{med:.3f}",
        f"{min(secs):.3f}", f"{max(secs):.3f}", f"{st.stdev(secs):.3f}" if len(secs) > 1 else "",
        f"{rs[0]['bytes'] / 1048576 / med:.1f}", f"{st.median(r['cpu_secs'] for r in rs):.2f}",
        "net" if net else ""])))
text = "\n".join(out)
print(text)
if csv:
    open(csv, "w").write(text + "\n")
