#!/bin/sh
# A/B (ABAB): büyük çıktıda (seq 1 N) bellek tepe/kalıcı değeri, baz ve yamalı ikili dönüşümlü. Kilit altında çağrılır.
# Kullanım: ab-big.sh <baz_ikili> <yamalı_ikili> <çıktı_klasörü> [N] [tekrar]
set -eu
base=$1 patch=$2 out=$3 n=${4:-5000000} rep=${5:-2}
here=$(dirname "$0")
i=1
while [ "$i" -le "$rep" ]; do
  for v in base patch; do
    if [ "$v" = base ]; then app=$base; else app=$patch; fi
    node "$here/measure.mjs" --app "$app" --out "$out/ab-$v-$i.json" --cycles 0 --idle 5 --big "$n" --bigRepeat 0 --port 4601 \
      > "$out/ab-$v-$i.log" 2>&1 || echo "hata: $v $i"
  done
  i=$((i + 1))
done
