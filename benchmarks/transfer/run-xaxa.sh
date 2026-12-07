#!/usr/bin/env bash
# XAXA backend transfer benchmark: runs e2e::bench::bench_transfer from the compiled lib test binary.
# Usage: run-xaxa.sh <test binary> <sshd/env> <data> <work dir> <case,case> <reps> <out.jsonl> [label] [port]
# Binary: CARGO_TARGET_DIR=<target> cargo test --release --lib --no-run  (the "Executable" path in the output)
# Display: xvfb-run is used for GTK (no window opens on the real session).
set -euo pipefail
bin=${1:?}; envf=${2:?}; data=${3:?}; work=${4:?}; cases=${5:?}; reps=${6:?}; out=${7:?}
label=${8:-xaxa}; port=${9:-}
set -a; . "$envf"; set +a
[ -n "$port" ] && XAXA_BENCH_SSH=127.0.0.1:$port
tmp="$work/tmp"; mkdir -p "$tmp"
TMPDIR="$tmp" XAXA_BENCH_SSH=$XAXA_BENCH_SSH XAXA_BENCH_DATA="$data" XAXA_BENCH_WORK="$work" \
XAXA_BENCH_CASES="$cases" XAXA_BENCH_REPS="$reps" XAXA_BENCH_OUT="$out" XAXA_BENCH_LABEL="$label" \
  xvfb-run -a "$bin" --ignored --exact ssh::e2e::bench::bench_transfer --test-threads=1 --nocapture 2>&1 \
  | grep -v '^$' | tail -n 200
