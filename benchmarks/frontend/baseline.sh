#!/usr/bin/env bash
# Usage: benchmarks/frontend/baseline.sh <out-dir>  (from the worktree root)
# Records the timings and output of npm run build / check / test. The lock must be taken externally (flock).
set -u
export LC_ALL=C  # printf decimal separator
out=${1:-benchmarks/results/06}
mkdir -p "$out"
for s in build check test; do
  t0=$(date +%s.%N)
  npm run "$s" > "$out/$s.log" 2>&1; rc=$?
  t1=$(date +%s.%N)
  printf '{"script":"%s","exit":%d,"wall_s":%.2f}\n' "$s" "$rc" "$(python3 -c "print($t1-$t0)")" >> "$out/timings.jsonl"
done
