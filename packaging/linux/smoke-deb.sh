#!/usr/bin/env bash
# Extracts a Debian package, checks its layout and runs the startup smoke test.
# Usage: smoke-deb.sh <deb> [seconds]
set -euo pipefail

deb=$1
secs=${2:-8}
[[ -f $deb ]] || { echo "File not found: $deb" >&2; exit 2; }
deb=$(cd "$(dirname "$deb")" && pwd)/$(basename "$deb")

here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/root"
if command -v dpkg-deb >/dev/null; then
  dpkg-deb -x "$deb" "$tmp/root"
else
  mkdir -p "$tmp/outer"
  (cd "$tmp/outer" && bsdtar -xf "$deb")
  data=$(find "$tmp/outer" -maxdepth 1 -name 'data.tar.*' -print -quit)
  [[ -n $data ]] || { echo "No data.tar in $deb" >&2; exit 1; }
  tar -xf "$data" -C "$tmp/root"
fi

root=$tmp/root
test -x "$root/usr/bin/xaxa-terminal" || { echo "Missing /usr/bin/xaxa-terminal" >&2; exit 1; }
test -x "$root/usr/bin/xaxa-mcp" || { echo "Missing /usr/bin/xaxa-mcp" >&2; exit 1; }
test -f "$root/usr/share/applications/xaxa-terminal.desktop" || { echo "Missing desktop entry" >&2; exit 1; }
if command -v desktop-file-validate >/dev/null; then
  desktop-file-validate "$root/usr/share/applications/xaxa-terminal.desktop"
fi
# The release package ships the optional FreeRDP 3 bridge next to the binary layout.
if [[ -f $root/usr/lib/xaxa-terminal/libxaxa_freerdp.so ]]; then
  echo "ok: FreeRDP 3 bridge is packaged"
else
  echo "note: no FreeRDP 3 bridge in this package (IronRDP fallback is used)"
fi

bash "$here/smoke.sh" "$root/usr/bin/xaxa-terminal" "$secs"
