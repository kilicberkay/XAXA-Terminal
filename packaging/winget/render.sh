#!/usr/bin/env bash
# Usage: render.sh <version> <x64-setup.exe> <output dir>
set -euo pipefail

[[ $# -eq 3 ]] || { echo "Usage: $0 <version> <x64-setup.exe> <output>" >&2; exit 2; }
ver=$1 exe=$2 out=$3
[[ $ver =~ ^[0-9]+(\.[0-9]+)*$ ]] || { echo "Invalid version: $ver" >&2; exit 2; }
[[ -f $exe ]] || { echo "File not found: $exe" >&2; exit 2; }

here=$(dirname "$0")
mkdir -p "$out"
asset=$(basename "$exe")
[[ $asset =~ ^[[:alnum:]._+-]+$ ]] || { echo "Unexpected asset name: $asset" >&2; exit 2; }
sha=$(sha256sum "$exe" | cut -d' ' -f1 | tr '[:lower:]' '[:upper:]')

for f in kilicberkay.XAXATerminal.yaml kilicberkay.XAXATerminal.installer.yaml kilicberkay.XAXATerminal.locale.en-US.yaml; do
  sed -e "s|@PKGVER@|$ver|g" \
      -e "s|@EXE_ASSET@|$asset|g" \
      -e "s|@EXE_SHA256@|$sha|g" \
      "$here/$f" > "$out/$f"
  if grep -q '@[A-Z0-9_]*@' "$out/$f"; then
    echo "Unfilled placeholder left in $f" >&2; exit 1
  fi
done

echo "Generated Winget manifests in: $out"
