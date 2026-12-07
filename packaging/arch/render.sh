#!/usr/bin/env bash
# Usage: render.sh <version> <amd64 .deb> <LICENSE> <output dir>
# Fills in the PKGBUILD template and generates .SRCINFO without makepkg.
set -euo pipefail

[[ $# -eq 4 ]] || { echo "Usage: $0 <version> <deb> <LICENSE> <output>" >&2; exit 2; }
ver=$1 deb=$2 license=$3 out=$4
[[ $ver =~ ^[0-9]+(\.[0-9]+)*$ ]] || { echo "Invalid version: $ver" >&2; exit 2; }
[[ -f $deb && -f $license ]] || { echo "File not found: $deb / $license" >&2; exit 2; }

here=$(dirname "$0")
mkdir -p "$out"
# GitHub turns spaces in asset names into dots; only this safe name is used in the URL.
asset=$(basename "$deb")
[[ $asset =~ ^[A-Za-z0-9._+-]+$ ]] || { echo "Unexpected asset name: $asset" >&2; exit 2; }

sed -e "s|@PKGVER@|$ver|g" \
    -e "s|@DEB_ASSET@|$asset|g" \
    -e "s|@DEB_SHA256@|$(sha256sum "$deb" | cut -d' ' -f1)|g" \
    -e "s|@LICENSE_SHA256@|$(sha256sum "$license" | cut -d' ' -f1)|g" \
    "$here/PKGBUILD" > "$out/PKGBUILD"

if grep -q '@[A-Z0-9_]*@' "$out/PKGBUILD"; then
  echo "Unfilled placeholder left" >&2; exit 1
fi

# PKGBUILD is bash: source it in a subshell and write the variables in .SRCINFO format.
(
  # shellcheck disable=SC1091
  source "$out/PKGBUILD"
  kv() { local k=$1; shift; for v in "$@"; do printf '\t%s = %s\n' "$k" "$v"; done; }
  echo "pkgbase = $pkgname"
  kv pkgdesc "$pkgdesc"
  kv pkgver "$pkgver"
  kv pkgrel "$pkgrel"
  kv url "$url"
  kv arch "${arch[@]}"
  kv license "${license[@]}"
  kv depends "${depends[@]}"
  kv optdepends "${optdepends[@]}"
  kv provides "${provides[@]}"
  kv conflicts "${conflicts[@]}"
  kv options "${options[@]}"
  kv source "${source[@]}"
  kv sha256sums "${sha256sums[@]}"
  echo
  echo "pkgname = $pkgname"
) > "$out/.SRCINFO"

echo "Generated: $out/PKGBUILD $out/.SRCINFO"
