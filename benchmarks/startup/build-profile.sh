#!/usr/bin/env bash
# Builds an alternative release profile without touching Cargo.toml; records the binary and the time.
# Usage: build-profile.sh <name> [--config 'profile.release.X=Y' ...]
# Environment: CARGO_TARGET_DIR (required, to avoid locking the shared target), LOCK (flock file), OUT (binary/measurement dir)
set -euo pipefail
name=$1; shift
: "${CARGO_TARGET_DIR:?CARGO_TARGET_DIR gerekli}"
root=$(cd "$(dirname "$0")/../.." && pwd)
OUT=${OUT:-$root/benchmarks/results/08}
LOCK=${LOCK:-<scratch>/bench.lock}
mkdir -p "$OUT/bin"
cd "$root/src-tauri"
# Same as tauri build: the custom-protocol feature embeds dist/ into the binary (dist must be built beforehand)
# /usr/bin/time is not on this machine: bash's time (real/user/sys s)
flock "$LOCK" bash -c 'TIMEFORMAT="real %R user %U sys %S"; { time cargo build --release --offline --features tauri/custom-protocol "$@" >/dev/null 2>"$0.log"; } 2>"$0"' \
  "$OUT/build-$name.time" "$@"
tail -2 "$OUT/build-$name.time.log"
cp "$CARGO_TARGET_DIR/release/xaxa-terminal" "$OUT/bin/xaxa-terminal-$name"
stat -c "%n %s" "$OUT/bin/xaxa-terminal-$name"
cat "$OUT/build-$name.time"
