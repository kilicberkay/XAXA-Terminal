#!/usr/bin/env python3
"""Sürdürülebilirlik metrikleri (yalnız stdlib). Kullanım: python3 -I metrics.py <depo-kökü> <çıktı.json>"""
import json, os, re, sys
from collections import defaultdict

root, out = sys.argv[1], sys.argv[2]
SRC_DIRS = ["src", "src-tauri/src"]

def files(exts):
    for d in SRC_DIRS:
        for dp, _, fns in os.walk(os.path.join(root, d)):
            for fn in fns:
                if fn.endswith(exts):
                    yield os.path.join(dp, fn)

def is_test(p):
    return ".test." in p or p.endswith(("test-utils.ts", "test-setup.ts", "terminal-fakes.ts"))

def rust_prod_lines(text):
    # #[cfg(test)] mod tests { ... } bloklarını çıkar
    lines = text.split("\n")
    keep, i = [], 0
    while i < len(lines):
        if lines[i].strip() == "#[cfg(test)]" and i + 1 < len(lines) and re.match(r"\s*mod \w+\s*\{", lines[i + 1]):
            depth, j = 0, i + 1
            while j < len(lines):
                depth += lines[j].count("{") - lines[j].count("}")
                j += 1
                if depth == 0:
                    break
            i = j
            continue
        keep.append(lines[i]); i += 1
    return keep

def nonblank(ls):
    return sum(1 for l in ls if l.strip() and not l.strip().startswith("//"))

metrics = {"files": {}, "functions": []}
totals = defaultdict(lambda: [0, 0])
for p in files((".rs", ".ts", ".svelte")):
    rel = os.path.relpath(p, root)
    text = open(p, encoding="utf-8").read()
    if is_test(rel):
        kind = "test"; ls = text.split("\n")
    elif rel.endswith(".rs"):
        kind = "rust"; ls = rust_prod_lines(text)
        totals["rust_inline_tests"][1] += nonblank(text.split("\n")) - nonblank(ls)
    else:
        kind = "ts" if rel.endswith(".ts") else "svelte"; ls = text.split("\n")
    n = nonblank(ls)
    metrics["files"][rel] = {"kind": kind, "lines": n}
    totals[kind][0] += 1; totals[kind][1] += n
    # Fonksiyon uzunluğu: imza satırından eşleşen kapanış parantezine kadar (yaklaşık)
    if kind == "test":
        continue
    sig = re.compile(r"^\s*(pub(\([^)]*\))?\s+)?(async\s+)?fn\s+(\w+)") if kind == "rust" else \
          re.compile(r"^\s*(export\s+)?(async\s+)?function\s+(\w+)|^\s*(export\s+)?const\s+(\w+)\s*=\s*(async\s*)?\([^)]*\)\s*(:\s*[^=]+)?=>\s*\{\s*$|^\s{2}(async\s+)?(\w+)\s*\([^)]*\)\s*(:\s*[^{]+)?\{\s*$")
    for i, l in enumerate(ls):
        m = sig.match(l)
        if not m:
            continue
        name = [g for g in m.groups() if g and re.fullmatch(r"\w+", g) and g not in ("pub", "async", "export", "fn", "function", "const")]
        name = name[-1] if name else "?"
        if name in ("if", "for", "while", "switch", "catch"):
            continue
        depth, started, j = 0, False, i
        while j < len(ls):
            s = re.sub(r'"(\\.|[^"\\])*"', '""', ls[j])
            depth += s.count("{") - s.count("}")
            if "{" in s: started = True
            if started and depth <= 0:
                break
            if not started and s.rstrip().endswith(";"):
                break
            j += 1
        if started:
            metrics["functions"].append({"file": rel, "fn": name, "line": i + 1, "len": j - i + 1})

metrics["totals"] = {k: {"files": v[0], "lines": v[1]} for k, v in totals.items()}
metrics["functions"].sort(key=lambda f: -f["len"])
metrics["top15"] = metrics["functions"][:15]

# Locale paritesi
loc = os.path.join(root, "src/locales")
keys = {}
for lang in sorted(os.listdir(loc)):
    ks = set()
    for fn in [f for f in os.listdir(os.path.join(loc, lang)) if f.endswith(".json")]:
        ks |= set(json.load(open(os.path.join(loc, lang, fn), encoding="utf-8")))
    keys[lang] = ks
en = keys["en"]
metrics["locale_parity"] = {l: {"missing": sorted(en - k), "extra": sorted(k - en), "count": len(k)} for l, k in keys.items()}

# Anahtar kullanımı: tam literal eşleşme; yoksa dinamik önek eşleşmesi
corpus = ""
for p in list(files((".rs", ".ts", ".svelte"))) + [os.path.join(root, "index.html")]:
    rel = os.path.relpath(p, root)
    if is_test(rel) or "/locales/" in rel:
        continue
    corpus += open(p, encoding="utf-8").read() + "\n"
prefixes = set(re.findall(r'[`"\']([a-zA-Z]+(?:\.[a-zA-Z0-9]+)*\.)\$\{', corpus))  # `err.${x}`
prefixes |= set(re.findall(r'"([a-zA-Z]+(?:\.[a-zA-Z0-9]+)*\.)"\s*\+', corpus))
prefixes |= set(re.findall(r'format!\("([a-zA-Z]+(?:\.[a-zA-Z0-9]+)*\.)\{', corpus))
unused, dynamic = [], []
for k in sorted(en):
    if re.search(r'["\'`]' + re.escape(k) + r'["\'`]', corpus):
        continue
    # çoğul/son ek: "x.y" + suffix
    if any(k.startswith(p) for p in prefixes):
        dynamic.append(k); continue
    unused.append(k)
metrics["i18n"] = {"keys": len(en), "unused_literal": unused, "dynamic_prefix_only": dynamic, "prefixes": sorted(prefixes)}
json.dump(metrics, open(out, "w"), ensure_ascii=False, indent=1)
print(json.dumps(metrics["totals"], indent=1))
for f in metrics["top15"]: print(f'{f["len"]:4} {f["file"]}:{f["line"]} {f["fn"]}')
print("parity:", {l: (len(v["missing"]), len(v["extra"])) for l, v in metrics["locale_parity"].items()})
print("i18n keys", len(en), "unused", len(unused), "dynamic-only", len(dynamic))
print("prefixes", sorted(prefixes))
