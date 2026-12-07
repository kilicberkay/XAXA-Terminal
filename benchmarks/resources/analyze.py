#!/usr/bin/env python3
"""Summarizes measure.mjs output: per-process/total PSS, idle CPU, cycle slope (leak or plateau).
Usage: python3 -I analyze.py run1.json [run2.json ...]"""
import json
import sys


def slope(ys):
    """Least-squares slope (unit / step)."""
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
    rows = ["| process | PSS MB | USS MB | Pss_Anon MB | RSS MB | threads | fd |", "|---|---|---|---|---|---|---|"]
    for p in s["procs"]:
        rows.append(f"| {p['comm']} ({p['kind']}) | {mb(p['pssKb'])} | {mb(p.get('ussKb'))} | {mb(p['pssAnonKb'])} | {mb(p['rssKb'])} | {p['threads']} | {p['fds']} |")
    t = s["total"]
    rows.append(f"| **total ({t['n']} processes)** | **{mb(t['pssKb'])}** | {mb(t.get('ussKb'))} | | {mb(t['rssKb'])} | {t['threads']} | {t['fds']} |")
    return "\n".join(rows)


for path in sys.argv[1:]:
    r = json.load(open(path))
    ph = r["phases"]
    print(f"## {path}\n\nsettings: {r.get('settings')}  error: {r.get('error', 'none')}\n")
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
        print(f"\n### {n} tab open/close cycle\n")
        print("| metric | cycle 0 | cycle 20 | last | slope/cycle (first half) | slope/cycle (second half) |")
        print("|---|---|---|---|---|---|")
        half = len(cyc) // 2
        for k in ("pssKb", "ussKb", "appPss", "appUss", "webPss", "webUss", "netPss", "threads", "appThreads", "fds", "appFds", "webFds", "shells"):
            ys = [c.get(k) or 0 for c in cyc]
            i20 = min(20, n)
            print(f"| {k} | {ys[0]} | {ys[i20]} | {ys[-1]} | {slope(ys[:half]):.1f} | {slope(ys[half:]):.1f} |")
        end = ph["cyclesEnd"]["total"]
        print(f"\nwhen settled: PSS {mb(end['pssKb'])} MB, threads {end['threads']}, fd {end['fds']}, processes {end['n']}")
        print(f"CPU during cycles: {ph['cyclesCpu']['totalPct']:.1f}% ({ph['cyclesCpu']['seconds']:.0f} s)")
    if "big" in ph:
        b = ph["big"]
        print(f"\n### large output: seq 1 {b['lines']} ({b['bytes'] / 1e6:.1f} MB)\n")
        print(f"- shell done: {b['shellDoneMs']} ms; frontend settled: {b['drainedMs']} ms")
        print(f"- CPU (before→settled): " + ", ".join(f"{k} {v:.0f}%" for k, v in b["cpu"]["byKind"].items()) + f" ({b['cpu']['seconds']:.1f} s)")
        print("- tepe PSS: " + ", ".join(f"{k} {mb(v)} MB" for k, v in b["peakPssKbByProc"].items()))
        for k in ("before", "after", "after10s", "afterClose"):
            s = b[k]
            print(f"- {s['label']}: toplam PSS {mb(s['total']['pssKb'])} / USS {mb(s['total'].get('ussKb'))} MB; " + ", ".join(f"{kk} {mb(v['pssKb'])}/{mb(v.get('ussKb'))}" for kk, v in s["byKind"].items()))
    rep = r["series"].get("bigRepeat")
    if rep:
        print("\n### large output repeat (open → seq → close)\n\n| step | total PSS MB | total USS MB | app USS | web USS | web Pss_Anon | app threads | app fd |\n|---|---|---|---|---|---|---|---|")
        for x in rep:
            print(f"| {x['label']} | {mb(x['pssKb'])} | {mb(x.get('ussKb'))} | {mb(x.get('appUss'))} | {mb(x.get('webUss'))} | {mb(x['webAnon'])} | {x['appThreads']} | {x['appFds']} |")
    print()
