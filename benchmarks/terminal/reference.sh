#!/usr/bin/env bash
# Reference: runs the same command inside alacritty / konsole (Xvfb, isolated HOME) and prints the shell `time` real duration.
# These terminals apply backpressure at the PTY read rate: the shell-side time ≈ the terminal consumption time.
# Usage: reference.sh <reps> '<command>'   Output: CSV rows (terminal,command,rep,real_s)
set -u
reps=${1:-3}; cmd=${2:-seq 1 2000000}
DISP=${BENCH_REF_DISPLAY:-:98}
tmp=$(mktemp -d "${BENCH_TMP:-/tmp}/ref-XXXX")
Xvfb "$DISP" -screen 0 1600x1000x24 -nolisten tcp >/dev/null 2>&1 & xpid=$!
sleep 0.8
export LC_ALL=C DISPLAY=$DISP HOME=$tmp XDG_CONFIG_HOME=$tmp/.config XDG_DATA_HOME=$tmp/.local/share XDG_CACHE_HOME=$tmp/.cache QT_QPA_PLATFORM=xcb
unset WAYLAND_DISPLAY
inner="TIMEFORMAT=%R; { time $cmd ; } 2>$tmp/t; sleep 0.2"
for i in $(seq 1 "$reps"); do
  for term in alacritty konsole; do
    rm -f "$tmp/t"
    case $term in
      alacritty) timeout 600 alacritty -o 'window.dimensions.columns=150' -o 'window.dimensions.lines=45' -e bash -c "$inner" >/dev/null 2>&1 ;;
      konsole) timeout 600 konsole --separate --nofork -e bash -c "$inner" >/dev/null 2>&1 ;;
    esac
    echo "$term,$cmd,$i,$(cat "$tmp/t" 2>/dev/null || echo NA)"
  done
done
kill $xpid; rm -rf "$tmp"
