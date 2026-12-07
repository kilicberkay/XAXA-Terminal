#!/usr/bin/env python3
"""Tabulates ab-big.sh output: shell finish, frontend settle, peak and retained memory (MB), CPU-seconds.
Usage: python3 -I ab_summary.py results/07/ab-*.json"""
import json
import sys

print("| run | shell ms | settled ms | peak app PSS | peak web PSS | peak total PSS | after app USS | after web USS | total USS on close | app CPU-s | web CPU-s |")
print("|---|---|---|---|---|---|---|---|---|---|---|")
for path in sys.argv[1:]:
    r = json.load(open(path))
    if r.get("error"):
        print(f"| {path} | error |")
        continue
    b = r["phases"]["big"]
    peak = b["peakPssKbByProc"]
    app = max(v for k, v in peak.items() if k.startswith("app:")) / 1024
    web = max(v for k, v in peak.items() if k.startswith("web:")) / 1024
    tot = max(x["pssKb"] for x in r["series"]["big"]) / 1024
    a = b["after"]["byKind"]
    cpu = b["cpu"]
    secs = cpu["seconds"]
    name = path.rsplit("/", 1)[-1].removesuffix(".json")
    print(
        f"| {name} | {b['shellDoneMs']} | {b['drainedMs']} | {app:.0f} | {web:.0f} | {tot:.0f} | {a['app']['ussKb'] / 1024:.0f} | "
        f"{a['web']['ussKb'] / 1024:.0f} | {b['afterClose']['total']['ussKb'] / 1024:.0f} | "
        f"{cpu['byKind'].get('app', 0) * secs / 100:.2f} | {cpu['byKind'].get('web', 0) * secs / 100:.2f} |"
    )
