#!/usr/bin/env bash
# Usage: render.sh <version> <aarch64 .dmg> <x64 .dmg> <output dir>
set -euo pipefail

[[ $# -eq 4 ]] || { echo "Usage: $0 <version> <aarch64.dmg> <x64.dmg> <output>" >&2; exit 2; }
ver=$1 arm_dmg=$2 x64_dmg=$3 out=$4
[[ $ver =~ ^[0-9]+(\.[0-9]+)*$ ]] || { echo "Invalid version: $ver" >&2; exit 2; }
[[ -f $arm_dmg && -f $x64_dmg ]] || { echo "File not found: $arm_dmg / $x64_dmg" >&2; exit 2; }

here=$(dirname "$0")
mkdir -p "$out"

sed -e "s|@PKGVER@|$ver|g" \
    -e "s|@ARM_SHA256@|$(sha256sum "$arm_dmg" | cut -d' ' -f1)|g" \
    -e "s|@X64_SHA256@|$(sha256sum "$x64_dmg" | cut -d' ' -f1)|g" \
    "$here/xaxa-terminal.rb" > "$out/xaxa-terminal.rb"

if grep -q '@[A-Z0-9_]*@' "$out/xaxa-terminal.rb"; then
  echo "Unfilled placeholder left" >&2; exit 1
fi

echo "Generated: $out/xaxa-terminal.rb"
