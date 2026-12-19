#!/bin/sh
# Xvfb + moving ffplay test pattern + x11vnc with password auth on 127.0.0.1:5900.
set -eu
export DISPLAY=:78
Xvfb :78 -screen 0 800x600x24 -nolisten tcp -ac >/tmp/xvfb.log 2>&1 &
XVFB=$!
i=0
until [ -S /tmp/.X11-unix/X78 ] || [ "$i" -ge 50 ]; do i=$((i + 1)); sleep 0.1; done
[ -S /tmp/.X11-unix/X78 ] || { cat /tmp/xvfb.log >&2; exit 1; }
SDL_AUDIODRIVER=dummy ffplay -loglevel error -f lavfi -i testsrc2=size=800x600:rate=10 \
  -noborder -an -window_title xaxa-vnc >/tmp/ffplay.log 2>&1 &
FFPLAY=$!
sleep 1
x11vnc -display :78 -localhost -rfbport 5900 -rfbauth /etc/x11vnc.pass \
  -forever -shared -noxdamage -noshm -quiet &
VNC=$!
trap 'kill "$VNC" "$FFPLAY" "$XVFB" 2>/dev/null || true' TERM INT
wait "$VNC"
