#!/usr/bin/env python3
"""Yerel dil sözlüklerinin JavaScriptCore'da (Tauri/Linux motoru) ayrıştırma+çalıştırma maliyeti.
A: 10 dil (bugünkü eager glob), B: yalnız en + tr (tembel yükleme sonrası açılış). Her koşu ayrı jsc süreci;
dosya içinde preciseTime ile ölçülür (süreç açılışı hariç değil, kaynak yükleme dahil: jsc dosyayı okur+ayrıştırır).
Kullanım: python3 benchmarks/frontend/locale-jsc.py <çıktı.json>  (worktree kökünden, flock altında)"""
import json, os, statistics, subprocess, sys, tempfile, time

JSC = "/usr/lib/webkit2gtk-4.1/jsc"
root = "src/locales"
def module_src(langs):
    parts = []
    for l in langs:
        for f in sorted(os.listdir(f"{root}/{l}")):
            d = json.load(open(f"{root}/{l}/{f}", encoding="utf8"))
            parts.append(f'["{l}",{json.dumps(d, ensure_ascii=False, separators=(",", ":"))}]')
    # i18n.svelte.ts içindeki birleştirme döngüsünün aynısı
    return ("var t0=preciseTime();var files=[" + ",".join(parts) + "];var dicts={};"
            "for(var [l,d] of files){dicts[l]={...dicts[l],...d};}"
            "print(JSON.stringify({ms:(preciseTime()-t0)*1000,langs:Object.keys(dicts).length}));")

all_langs = sorted(os.listdir(root))
tmp = tempfile.mkdtemp()
srcs = {"all10": module_src(all_langs), "en_tr": module_src(["en", "tr"])}
paths = {}
for k, s in srcs.items():
    paths[k] = f"{tmp}/{k}.js"; open(paths[k], "w", encoding="utf8").write(s)
res = {k: {"bytes": len(s.encode()), "eval_ms": [], "proc_ms": []} for k, s in srcs.items()}
for i in range(15):
    for k in (["all10", "en_tr"] if i % 2 == 0 else ["en_tr", "all10"]):
        t = time.perf_counter()
        out = subprocess.run([JSC, paths[k]], capture_output=True, text=True, check=True).stdout
        res[k]["proc_ms"].append((time.perf_counter() - t) * 1000)
        res[k]["eval_ms"].append(json.loads(out)["ms"])
summary = {k: {"bytes": v["bytes"], **{m: {"median": statistics.median(v[m]), "min": min(v[m]), "max": max(v[m]),
           "stdev": statistics.stdev(v[m])} for m in ("eval_ms", "proc_ms")}} for k, v in res.items()}
json.dump({"n": 15, "jsc": JSC, "summary": summary, "raw": res}, open(sys.argv[1], "w"), indent=2)
print(json.dumps(summary, indent=2))
