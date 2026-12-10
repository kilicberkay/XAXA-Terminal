#!/usr/bin/env bash
# Usage: render.sh <version> <x64-portable.zip> <output dir>
set -euo pipefail

[[ $# -eq 3 ]] || { echo "Usage: $0 <version> <x64-portable.zip> <output>" >&2; exit 2; }
ver=$1 zip=$2 out=$3
[[ $ver =~ ^[0-9]+(\.[0-9]+)*$ ]] || { echo "Invalid version: $ver" >&2; exit 2; }
[[ -f $zip ]] || { echo "File not found: $zip" >&2; exit 2; }

here=$(dirname "$0")
mkdir -p "$out"
asset=$(basename "$zip")
[[ $asset =~ ^[[:alnum:]._+-]+$ ]] || { echo "Unexpected asset name: $asset" >&2; exit 2; }

sed -e "s|@PKGVER@|$ver|g" \
    -e "s|@ZIP_ASSET@|$asset|g" \
    -e "s|@ZIP_SHA256@|$(sha256sum "$zip" | cut -d' ' -f1)|g" \
    "$here/xaxa-terminal.json" > "$out/xaxa-terminal.json"

if grep -q '@[A-Z0-9_]*@' "$out/xaxa-terminal.json"; then
  echo "Unfilled placeholder left" >&2; exit 1
fi

echo "Generated: $out/xaxa-terminal.json"
