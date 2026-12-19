#!/usr/bin/env bash
# Startup smoke test for a Linux package binary.
# Runs the app in an isolated HOME/XDG dir and its own D-Bus session under Xvfb.
# The app must stay alive for the whole timeout without crashing; a clean exit is also accepted.
# Usage: smoke.sh <binary> [seconds]
set -euo pipefail

bin=$1
secs=${2:-8}
[[ -x $bin ]] || { echo "Not executable: $bin" >&2; exit 2; }
command -v xvfb-run >/dev/null || { echo "xvfb-run is required" >&2; exit 2; }
command -v dbus-run-session >/dev/null || { echo "dbus-run-session is required" >&2; exit 2; }

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
for d in .config .local/share .cache .local/state; do mkdir -p "$tmp/$d"; done
log=$tmp/app.log

set +e
HOME=$tmp XDG_CONFIG_HOME=$tmp/.config XDG_DATA_HOME=$tmp/.local/share \
  XDG_CACHE_HOME=$tmp/.cache XDG_STATE_HOME=$tmp/.local/state \
  timeout --signal=TERM --kill-after=5 "$secs" \
  xvfb-run -a --server-args="-screen 0 1280x800x24 -noreset" \
  dbus-run-session -- "$bin" >"$log" 2>&1
rc=$?
set -e

# 124: timeout stopped a running app. 0: the app exited cleanly on its own.
if [[ $rc -eq 124 || $rc -eq 0 ]]; then
  echo "ok: $bin stayed up for ${secs}s (exit $rc)"
  exit 0
fi

echo "FAIL: $bin exited with status $rc before ${secs}s" >&2
cat "$log" >&2
exit 1
