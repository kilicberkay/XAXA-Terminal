#!/bin/sh
# Xvfb + moving ffplay test pattern + FreeRDP shadow server on 127.0.0.1:3390.
# Authentication stays enabled: TLS-only security (-sec-nla -sec-ext) checks the login via PAM.
set -eu
export DISPLAY=:77
Xvfb :77 -screen 0 800x600x24 -nolisten tcp -ac >/tmp/xvfb.log 2>&1 &
XVFB=$!
i=0
until [ -S /tmp/.X11-unix/X77 ] || [ "$i" -ge 50 ]; do i=$((i + 1)); sleep 0.1; done
[ -S /tmp/.X11-unix/X77 ] || { cat /tmp/xvfb.log >&2; exit 1; }
SDL_AUDIODRIVER=dummy ffplay -loglevel error -f lavfi -i testsrc2=size=800x600:rate=10 \
  -noborder -an -window_title xaxa-rdp >/tmp/ffplay.log 2>&1 &
FFPLAY=$!
sleep 1
freerdp-shadow-cli3 /bind-address:127.0.0.1 /port:3390 /sec:tls -sec-nla -sec-ext &
SHADOW=$!
trap 'kill "$SHADOW" "$FFPLAY" "$XVFB" 2>/dev/null || true' TERM INT
wait "$SHADOW"
