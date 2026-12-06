#!/usr/bin/env python3
"""Yinelenen kod blokları: boşluk normalize edilmiş N satırlık pencereler (test blokları hariç). Kullanım: dupes.py <kök> [N]"""
import os, re, sys
from collections import defaultdict
root = sys.argv[1]; N = int(sys.argv[2]) if len(sys.argv) > 2 else 6
win = defaultdict(list)
for d in ("src", "src-tauri/src"):
    for dp, _, fns in os.walk(os.path.join(root, d)):
        for fn in fns:
            p = os.path.join(dp, fn); rel = os.path.relpath(p, root)
            if not fn.endswith((".rs", ".ts", ".svelte")) or ".test." in fn or "/locales/" in rel:
                continue
            lines = open(p, encoding="utf-8").read().split("\n")
            # Rust: satır içi test modülünden sonrasını atla
            cut = next((i for i, l in enumerate(lines) if l.strip() == "#[cfg(test)]" and i + 1 < len(lines) and lines[i + 1].lstrip().startswith("mod ")), len(lines))
            norm = [(i, re.sub(r"\s+", " ", l).strip()) for i, l in enumerate(lines[:cut])]
            norm = [(i, l) for i, l in norm if l and not l.startswith(("//", "///", "*", "/*")) and len(l) > 3 and l not in ("}", "});", "})", "};", "{", "</div>")]
            for k in range(len(norm) - N + 1):
                key = "\n".join(l for _, l in norm[k:k + N])
                win[key].append((rel, norm[k][0] + 1))
seen = set(); out = []
for key, locs in win.items():
    if len(locs) < 2: continue
    sig = tuple(sorted(locs))
    if sig in seen: continue
    seen.add(sig); out.append((locs, key))
# Ardışık pencereleri birleştir: aynı dosya çiftinde art arda gelen eşleşmeleri tek blok say
blocks = defaultdict(list)
for locs, key in out:
    files = tuple(sorted({f for f, _ in locs}))
    blocks[files].append((min(l for _, l in locs), locs, key))
for files, items in sorted(blocks.items(), key=lambda x: -len(x[1])):
    items.sort()
    print(f"== {len(items):3} pencere  {' | '.join(files)}")
    print("   ", items[0][1][:4]); print("   ", items[0][2].split("\n")[0][:120])
