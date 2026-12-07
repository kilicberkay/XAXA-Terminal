#!/usr/bin/env python3
"""Tabulates ab-life.sh output: fresh USS, idle CPU, fd/threads/shells at the end of the cycle, cycle slope.
Usage: python3 -I life_summary.py results/07/flow/life-*.json"""
import json
import sys

print("| run | fresh USS MB | idle CPU no tabs % | idle CPU 1 tab % | cycle 0→last web USS MB | app fd 0→last | total fd 0→last | threads 0→settled | leftover shells |")
print("|---|---|---|---|---|---|---|---|---|")
for path in sys.argv[1:]:
    r = json.load(open(path))
    name = path.rsplit("/", 1)[-1].removesuffix(".json")
    if r.get("error"):
        print(f"| {name} | error: {r['error'][:80]} |")
        continue
    ph, cyc = r["phases"], r["series"]["cycles"]
    end = ph["cyclesEnd"]
    print(
        f"| {name} | {ph['fresh']['total']['ussKb'] / 1024:.0f} | {ph['idleNoTab']['cpu']['totalPct']:.2f} | "
        f"{ph['idleOneTab']['cpu']['totalPct']:.2f} | {cyc[0]['webUss'] / 1024:.0f}→{cyc[-1]['webUss'] / 1024:.0f} | "
        f"{cyc[0]['appFds']}→{cyc[-1]['appFds']} | {cyc[0]['fds']}→{end['total']['fds']} | "
        f"{cyc[0]['threads']}→{end['total']['threads']} | {end['byKind'].get('shell', {}).get('n', 0)} |"
    )
