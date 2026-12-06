#!/usr/bin/env bash
# Release profili alternatifini Cargo.toml'a dokunmadan derler; ikiliyi ve süreyi kaydeder.
# Kullanım: build-profile.sh <ad> [--config 'profile.release.X=Y' ...]
# Ortam: CARGO_TARGET_DIR (zorunlu, paylaşılan hedefi kilitlememek için), LOCK (flock dosyası), OUT (ikili/ölçüm dizini)
set -euo pipefail
name=$1; shift
: "${CARGO_TARGET_DIR:?CARGO_TARGET_DIR gerekli}"
root=$(cd "$(dirname "$0")/../.." && pwd)
OUT=${OUT:-$root/benchmarks/results/08}
LOCK=${LOCK:-<scratch>/bench.lock}
mkdir -p "$OUT/bin"
cd "$root/src-tauri"
# tauri build ile aynı: custom-protocol özelliği dist/'i ikiliye gömer (dist önceden üretilmiş olmalı)
# /usr/bin/time bu makinede yok: bash'in time'ı (gerçek/kullanıcı/sistem sn)
flock "$LOCK" bash -c 'TIMEFORMAT="real %R user %U sys %S"; { time cargo build --release --offline --features tauri/custom-protocol "$@" >/dev/null 2>"$0.log"; } 2>"$0"' \
  "$OUT/build-$name.time" "$@"
tail -2 "$OUT/build-$name.time.log"
cp "$CARGO_TARGET_DIR/release/xaxa-terminal" "$OUT/bin/xaxa-terminal-$name"
stat -c "%n %s" "$OUT/bin/xaxa-terminal-$name"
cat "$OUT/build-$name.time"
