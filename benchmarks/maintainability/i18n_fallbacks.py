#!/usr/bin/env python3
"""Kodda gömülü İngilizce yedek metinler (tr/label/tFallback(key, "yedek") ve has(k) ? t(k) : "yedek").
Kullanım: i18n_fallbacks.py <kök> [--rewrite]  (--rewrite: yedek metni silip çağrıyı t(key[, params]) yapar)"""
import glob, json, os, re, sys
root = sys.argv[1]; rewrite = "--rewrite" in sys.argv
en = {}
for f in glob.glob(os.path.join(root, "src/locales/en/*.json")):
    en.update(json.load(open(f, encoding="utf-8")))

def lit_end(s, i):
    """s[i] bir JS dize sabitinin başı; bitişin (dahil değil) indeksini döndürür. Şablonda ${...} iç içe olabilir."""
    q = s[i]; j = i + 1
    while j < len(s):
        c = s[j]
        if c == "\\": j += 2; continue
        if q == "`" and s.startswith("${", j):
            d = 1; j += 2
            while d:
                d += {"{": 1, "}": -1}.get(s[j], 0); j += 1
            continue
        if c == q: return j + 1
        j += 1
    raise ValueError("kapanmayan dize")

CALL = re.compile(r"\b(tr|label|tFallback)\(\s*")
total = drift = 0; report = []
for dp, _, fns in os.walk(os.path.join(root, "src")):
    for fn in fns:
        p = os.path.join(dp, fn)
        if not fn.endswith((".ts", ".svelte")) or ".test." in fn or "/locales/" in p: continue
        s = open(p, encoding="utf-8").read(); out = []; pos = 0; n = 0
        for m in CALL.finditer(s):
            k0 = m.end()
            if k0 < pos or s[k0] not in "\"'`": continue
            k1 = lit_end(s, k0); key = s[k0 + 1:k1 - 1]
            c = re.match(r"\s*,\s*", s[k1:])
            if not c or s[k1 + c.end()] not in "\"'`": continue
            f0 = k1 + c.end(); f1 = lit_end(s, f0); fb = s[f0 + 1:f1 - 1]
            total += 1; n += 1
            ev = en.get(key)
            if isinstance(ev, str) and ev != fb and "${" not in fb:
                drift += 1; report.append(f"{os.path.relpath(p, root)}: {key}\n    kod: {fb!r}\n    en : {ev!r}")
            # yeniden yazım: "tr(" → "t(", yedek ve önündeki virgül silinir
            out.append(s[pos:m.start()] + "t(" + s[k0:k1])
            rest = re.match(r"\s*,\s*", s[f1:])
            pos = f1 if not rest else f1  # params varsa ", params" olduğu gibi kalır
        if rewrite and n:
            out.append(s[pos:]); open(p, "w", encoding="utf-8").write("".join(out))
print(f"yedekli çağrı: {total}, en sözlüğünden farklı yedek: {drift}")
print("\n".join(report))
