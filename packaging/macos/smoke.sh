#!/usr/bin/env bash
# macOS release smoke test: launch the .app binary in an isolated HOME, keep it running for
# a few seconds (it must not crash on startup), then terminate it cleanly.
# Usage: smoke.sh <path/to/App.app> [seconds]
set -euo pipefail

app=$1
secs=${2:-8}
[[ -d $app/Contents ]] || { echo "Not an app bundle: $app" >&2; exit 2; }
name=${app##*/}
exe=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app/Contents/Info.plist" 2>/dev/null || true)
bin="$app/Contents/MacOS/${exe:-${name%.app}}"
[[ -x $bin ]] || { echo "Executable not found: $bin" >&2; exit 2; }

tmp=$(mktemp -d)
for d in .config .local/share .cache .local/state; do mkdir -p "$tmp/$d"; done
log=$tmp/app.log
pid=""
cleanup() {
  if [[ -n $pid ]] && kill -0 "$pid" 2>/dev/null; then
    kill -TERM "$pid" 2>/dev/null || true
    for _ in $(seq 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
    kill -KILL "$pid" 2>/dev/null || true
  fi
  wait "$pid" 2>/dev/null || true
  rm -rf "$tmp"
}
trap cleanup EXIT

HOME=$tmp XDG_CONFIG_HOME=$tmp/.config XDG_DATA_HOME=$tmp/.local/share \
  XDG_CACHE_HOME=$tmp/.cache XDG_STATE_HOME=$tmp/.local/state \
  "$bin" >"$log" 2>&1 &
pid=$!

for _ in $(seq $((secs * 2))); do
  if ! kill -0 "$pid" 2>/dev/null; then
    set +e
    wait "$pid"
    rc=$?
    set -e
    echo "FAIL: $app exited during the first ${secs}s (status $rc)" >&2
    cat "$log" >&2
    exit 1
  fi
  sleep 0.5
done

kill -TERM "$pid" 2>/dev/null || true
for _ in $(seq 50); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
if kill -0 "$pid" 2>/dev/null; then
  echo "FAIL: $app did not exit after SIGTERM" >&2
  cat "$log" >&2
  exit 1
fi
set +e
wait "$pid"
rc=$?
set -e
pid=""
# 0: handled SIGTERM and exited; 143: terminated by SIGTERM. A crash signal (134/139/...) fails.
if [[ $rc -ne 0 && $rc -ne 143 ]]; then
  echo "FAIL: $app exited with status $rc after SIGTERM (crash?)" >&2
  cat "$log" >&2
  exit 1
fi
echo "ok: $app stayed up for ${secs}s and shut down cleanly (status $rc)"
