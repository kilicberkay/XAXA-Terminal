#!/usr/bin/env python3
"""Summarizes bench_sftp_transfer jsonl per (tool, case, dir, rtt_ms): median/min/max seconds, median MiB/s,
failures (transfer error or SHA-256 mismatch) and median/max peak RSS delta.
Usage: summarize_sftp.py a.jsonl [b.jsonl ...] [--csv out.csv]
"""
import json, statistics as st, sys

args = sys.argv[1:]
csv = None
if "--csv" in args:
    i = args.index("--csv"); csv = args[i + 1]; del args[i:i + 2]
rows = {}
for p in args:
    for line in open(p):
        r = json.loads(line)
        rows.setdefault((r["tool"], r["case"], r["dir"], r["rtt_ms"]), []).append(r)
out = ["tool,case,dir,rtt_ms,n,failures,files,bytes,secs_median,secs_min,secs_max,"
       "mib_s_median,mib_s_min,mib_s_max,cpu_median,peak_delta_mib_median,peak_delta_mib_max"]
order = lambda kv: (kv[0][1], kv[0][2], kv[0][3], kv[0][0])
for (tool, case, d, rtt), rs in sorted(rows.items(), key=order):
    secs = [r["secs"] for r in rs]
    mib = [r["mib_s"] for r in rs]
    peak = [r["peak_delta_kib"] / 1024 for r in rs]
    fails = sum(1 for r in rs if not r["sha256_ok"])
    out.append(",".join(map(str, [tool, case, d, rtt, len(rs), fails, rs[0]["files"], rs[0]["bytes"],
        f"{st.median(secs):.3f}", f"{min(secs):.3f}", f"{max(secs):.3f}",
        f"{st.median(mib):.1f}", f"{min(mib):.1f}", f"{max(mib):.1f}",
        f"{st.median(r['cpu_secs'] for r in rs):.2f}", f"{st.median(peak):.1f}", f"{max(peak):.1f}"])))
text = "\n".join(out)
print(text)
if csv:
    open(csv, "w").write(text + "\n")
