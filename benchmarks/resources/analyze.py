#!/usr/bin/env python3
"""measure.mjs çıktısını özetler: süreç başı/toplam PSS, boşta CPU, döngü eğimi (sızıntı mı plato mu).
Kullanım: python3 -I analyze.py run1.json [run2.json ...]"""
import json
import sys


def slope(ys):
    """En küçük kareler eğimi (birim / adım)."""
    n = len(ys)
    if n < 2:
        return 0.0
    mx = (n - 1) / 2
    my = sum(ys) / n
    den = sum((i - mx) ** 2 for i in range(n))
    return sum((i - mx) * (y - my) for i, y in enumerate(ys)) / den


def mb(kb):
    return f"{(kb or 0) / 1024:.1f}"


def procs_table(s):
    rows = ["| süreç | PSS MB | USS MB | Pss_Anon MB | RSS MB | iş parçacığı | fd |", "|---|---|---|---|---|---|---|"]
    for p in s["procs"]:
        rows.append(f"| {p['comm']} ({p['kind']}) | {mb(p['pssKb'])} | {mb(p.get('ussKb'))} | {mb(p['pssAnonKb'])} | {mb(p['rssKb'])} | {p['threads']} | {p['fds']} |")
    t = s["total"]
    rows.append(f"| **toplam ({t['n']} süreç)** | **{mb(t['pssKb'])}** | {mb(t.get('ussKb'))} | | {mb(t['rssKb'])} | {t['threads']} | {t['fds']} |")
    return "\n".join(rows)


for path in sys.argv[1:]:
    r = json.load(open(path))
    ph = r["phases"]
    print(f"## {path}\n\nayarlar: {r.get('settings')}  hata: {r.get('error', 'yok')}\n")
    for key in ("fresh", "oneTab"):
        if key in ph:
            print(f"### {ph[key]['label']}\n\n{procs_table(ph[key])}\n")
    for key in ("idleNoTab", "idleOneTab"):
        if key in ph:
            c = ph[key]["cpu"]
            kinds = ", ".join(f"{k} {v:.2f}%" for k, v in c["byKind"].items())
            pss = [x["pssKb"] for x in ph[key]["pssSeries"]]
            print(f"- {key}: {c['seconds']:.0f} sn, toplam CPU {c['totalPct']:.2f}% ({kinds}); PSS {mb(pss[0])}→{mb(pss[-1])} MB")
    cyc = r["series"].get("cycles")
    if cyc:
        n = len(cyc) - 1
        print(f"\n### {n} sekme aç/kapat döngüsü\n")
        print("| ölçü | döngü 0 | döngü 20 | son | eğim/döngü (ilk yarı) | eğim/döngü (ikinci yarı) |")
        print("|---|---|---|---|---|---|")
        half = len(cyc) // 2
        for k in ("pssKb", "ussKb", "appPss", "appUss", "webPss", "webUss", "netPss", "threads", "appThreads", "fds", "appFds", "webFds", "shells"):
            ys = [c.get(k) or 0 for c in cyc]
            i20 = min(20, n)
            print(f"| {k} | {ys[0]} | {ys[i20]} | {ys[-1]} | {slope(ys[:half]):.1f} | {slope(ys[half:]):.1f} |")
        end = ph["cyclesEnd"]["total"]
        print(f"\nsakinleşince: PSS {mb(end['pssKb'])} MB, iş parçacığı {end['threads']}, fd {end['fds']}, süreç {end['n']}")
        print(f"döngü boyunca CPU: {ph['cyclesCpu']['totalPct']:.1f}% ({ph['cyclesCpu']['seconds']:.0f} sn)")
    if "big" in ph:
        b = ph["big"]
        print(f"\n### büyük çıktı: seq 1 {b['lines']} ({b['bytes'] / 1e6:.1f} MB)\n")
        print(f"- kabuk bitti: {b['shellDoneMs']} ms; ön yüz sakinleşti: {b['drainedMs']} ms")
        print(f"- CPU (önce→sakin): " + ", ".join(f"{k} {v:.0f}%" for k, v in b["cpu"]["byKind"].items()) + f" ({b['cpu']['seconds']:.1f} sn)")
        print("- tepe PSS: " + ", ".join(f"{k} {mb(v)} MB" for k, v in b["peakPssKbByProc"].items()))
        for k in ("before", "after", "after10s", "afterClose"):
            s = b[k]
            print(f"- {s['label']}: toplam PSS {mb(s['total']['pssKb'])} / USS {mb(s['total'].get('ussKb'))} MB; " + ", ".join(f"{kk} {mb(v['pssKb'])}/{mb(v.get('ussKb'))}" for kk, v in s["byKind"].items()))
    rep = r["series"].get("bigRepeat")
    if rep:
        print("\n### büyük çıktı tekrarı (aç → seq → kapat)\n\n| adım | toplam PSS MB | toplam USS MB | app USS | web USS | web Pss_Anon | app iş parç. | app fd |\n|---|---|---|---|---|---|---|---|")
        for x in rep:
            print(f"| {x['label']} | {mb(x['pssKb'])} | {mb(x.get('ussKb'))} | {mb(x.get('appUss'))} | {mb(x.get('webUss'))} | {mb(x['webAnon'])} | {x['appThreads']} | {x['appFds']} |")
    print()
