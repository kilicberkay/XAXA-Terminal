#!/usr/bin/env python3
"""ab-big.sh çıktılarını tablolar: kabuk bitişi, ön yüz sakinleşmesi, tepe ve kalıcı bellek (MB), CPU-saniye.
Kullanım: python3 -I ab_summary.py results/07/ab-*.json"""
import json
import sys

print("| koşu | kabuk ms | sakin ms | tepe app PSS | tepe web PSS | tepe toplam PSS | sonra app USS | sonra web USS | kapanınca toplam USS | app CPU-sn | web CPU-sn |")
print("|---|---|---|---|---|---|---|---|---|---|---|")
for path in sys.argv[1:]:
    r = json.load(open(path))
    if r.get("error"):
        print(f"| {path} | hata |")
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
