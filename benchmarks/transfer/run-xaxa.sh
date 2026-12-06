#!/usr/bin/env bash
# XAXA arka uç aktarım ölçümü: derlenmiş lib test ikilisindeki e2e::bench::bench_transfer'i koşturur.
# Kullanım: run-xaxa.sh <test ikilisi> <sshd/env> <veri> <iş klasörü> <case,case> <reps> <out.jsonl> [etiket] [port]
# İkili: CARGO_TARGET_DIR=<hedef> cargo test --release --lib --no-run  (çıktıdaki "Executable" yolu)
# Ekran: GTK için xvfb-run kullanılır (gerçek oturuma pencere açılmaz; zaten açılmaz).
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
