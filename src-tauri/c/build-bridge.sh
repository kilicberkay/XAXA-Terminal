#!/bin/sh
# Builds the FreeRDP 3 bridge as a shared library: build-bridge.sh <output file>
# The app loads it at runtime; when it or FreeRDP 3 is missing, RDP uses the built-in IronRDP engine.
# Needs a C compiler, pkg-config and the FreeRDP 3 development files; FFmpeg headers are optional
# (libavcodec itself is loaded at runtime, never linked).
set -eu

out=$1
here=$(cd "$(dirname "$0")" && pwd)
cc=${CC:-cc}

pkgs="freerdp3 freerdp-client3 winpr3"
pkg-config --atleast-version=3.0 $pkgs

cflags=$(pkg-config --cflags $pkgs)
libs=$(pkg-config --libs $pkgs)
if pkg-config --exists libavcodec libavutil; then
  cflags="$cflags $(pkg-config --cflags libavcodec libavutil) -DXAXA_HAS_AVCODEC=1"
fi

case "$(uname -s)" in
  Darwin) shared="-dynamiclib -install_name @rpath/$(basename "$out")" ;;
  *) shared="-shared -Wl,--no-undefined -Wl,-soname,$(basename "$out")" ;;
esac

mkdir -p "$(dirname "$out")"
# shellcheck disable=SC2086
"$cc" $shared -fPIC -O2 -std=c11 -D_POSIX_C_SOURCE=200809L -Wall -Wextra -Wno-deprecated-declarations \
  -I"$here" $cflags -o "$out" "$here/freerdp_bridge.c" $libs -ldl
