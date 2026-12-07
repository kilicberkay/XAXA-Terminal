#!/bin/sh
# A/B (ABAB): peak/retained memory on large output (seq 1 N), base and patched binaries interleaved. Called under a lock.
# Usage: ab-big.sh <base_binary> <patched_binary> <out_dir> [N] [reps]
set -eu
base=$1 patch=$2 out=$3 n=${4:-5000000} rep=${5:-2}
here=$(dirname "$0")
i=1
while [ "$i" -le "$rep" ]; do
  for v in base patch; do
    if [ "$v" = base ]; then app=$base; else app=$patch; fi
    node "$here/measure.mjs" --app "$app" --out "$out/ab-$v-$i.json" --cycles 0 --idle 5 --big "$n" --bigRepeat 0 --port 4601 \
      > "$out/ab-$v-$i.log" 2>&1 || echo "error: $v $i"
  done
  i=$((i + 1))
done
