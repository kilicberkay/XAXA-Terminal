#!/usr/bin/env bash
# A/B (ABAB): baseline and patched binaries interleaved in the same lock session. Each run is a fresh app process.
# Usage: ab.sh <patched binary> <reps> '<command>' [BENCH_BG=1 in the environment]
set -u
B=${1:?patched binary}; reps=${2:-3}; cmd=${3:-seq 1 2000000}
cd "$(dirname "$0")/../.."
for i in $(seq 1 "$reps"); do
  BENCH_LABEL=baseline timeout 1000 node benchmarks/terminal/flood.mjs 1 "$cmd" 2>/dev/null | grep '^{'
  BENCH_LABEL=${BENCH_B_LABEL:-coalesce} XAXA_BENCH_APP="$B" timeout 1000 node benchmarks/terminal/flood.mjs 1 "$cmd" 2>/dev/null | grep '^{'
done
