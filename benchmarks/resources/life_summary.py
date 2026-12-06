#!/usr/bin/env python3
"""ab-life.sh çıktılarını tablolar: taze USS, boşta CPU, döngü sonu fd/iş parçacığı/kabuk, döngü eğimi.
Kullanım: python3 -I life_summary.py results/07/flow/life-*.json"""
import json
import sys

print("| koşu | taze USS MB | boşta CPU sekmesiz % | boşta CPU 1 sekme % | döngü 0→son web USS MB | app fd 0→son | toplam fd 0→son | iş parçacığı 0→sakin | artık kabuk |")
print("|---|---|---|---|---|---|---|---|---|")
for path in sys.argv[1:]:
    r = json.load(open(path))
    name = path.rsplit("/", 1)[-1].removesuffix(".json")
    if r.get("error"):
        print(f"| {name} | hata: {r['error'][:80]} |")
        continue
    ph, cyc = r["phases"], r["series"]["cycles"]
    end = ph["cyclesEnd"]
    print(
        f"| {name} | {ph['fresh']['total']['ussKb'] / 1024:.0f} | {ph['idleNoTab']['cpu']['totalPct']:.2f} | "
        f"{ph['idleOneTab']['cpu']['totalPct']:.2f} | {cyc[0]['webUss'] / 1024:.0f}→{cyc[-1]['webUss'] / 1024:.0f} | "
        f"{cyc[0]['appFds']}→{cyc[-1]['appFds']} | {cyc[0]['fds']}→{end['total']['fds']} | "
        f"{cyc[0]['threads']}→{end['total']['threads']} | {end['byKind'].get('shell', {}).get('n', 0)} |"
    )
