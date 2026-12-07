#!/bin/sh
# A/B (ABAB) lifecycle: open/close N tabs + idle CPU, fd/threads. Called under a lock.
# Usage: ab-life.sh <base_binary> <patched_binary> <out_dir> [cycles] [reps]
set -eu
base=$1 patch=$2 out=$3 n=${4:-20} rep=${5:-2}
here=$(dirname "$0")
i=1
while [ "$i" -le "$rep" ]; do
  for v in base patch; do
    if [ "$v" = base ]; then app=$base; else app=$patch; fi
    node "$here/measure.mjs" --app "$app" --out "$out/life-$v-$i.json" --cycles "$n" --idle 60 --big 1000 --bigRepeat 0 --port 4621 \
      > "$out/life-$v-$i.log" 2>&1 || echo "error: $v $i"
  done
  i=$((i + 1))
done
