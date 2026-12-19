#!/usr/bin/env bash
# Extracts an AppImage (no FUSE in CI) and runs the startup smoke test.
# Usage: smoke-appimage.sh <AppImage> [seconds]
set -euo pipefail

image=$1
secs=${2:-8}
[[ -f $image ]] || { echo "File not found: $image" >&2; exit 2; }

here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
trap 'chmod -R u+w "$tmp" 2>/dev/null || true; rm -rf "$tmp"' EXIT
cp "$image" "$tmp/app.AppImage"
chmod +x "$tmp/app.AppImage"
(cd "$tmp" && ./app.AppImage --appimage-extract >/dev/null)
appdir="$tmp/squashfs-root"
[[ -x $appdir/AppRun ]] || { echo "AppImage has no AppRun" >&2; exit 1; }

echo "ok: extracted AppImage to $appdir"
bash "$here/smoke.sh" "$appdir/AppRun" "$secs"
