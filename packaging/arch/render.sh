#!/usr/bin/env bash
# Kullanım: render.sh <sürüm> <amd64 .deb> <LICENSE> <çıktı klasörü>
# Şablon PKGBUILD'i doldurur ve makepkg olmadan .SRCINFO üretir.
set -euo pipefail

[[ $# -eq 4 ]] || { echo "Kullanım: $0 <sürüm> <deb> <LICENSE> <çıktı>" >&2; exit 2; }
ver=$1 deb=$2 license=$3 out=$4
[[ $ver =~ ^[0-9]+(\.[0-9]+)*$ ]] || { echo "Geçersiz sürüm: $ver" >&2; exit 2; }
[[ -f $deb && -f $license ]] || { echo "Dosya bulunamadı: $deb / $license" >&2; exit 2; }

here=$(dirname "$0")
mkdir -p "$out"
# GitHub varlık adındaki boşlukları noktaya çevirir; URL'de yalnızca bu güvenli ad kullanılır.
asset=$(basename "$deb")
[[ $asset =~ ^[A-Za-z0-9._+-]+$ ]] || { echo "Beklenmeyen varlık adı: $asset" >&2; exit 2; }

sed -e "s|@PKGVER@|$ver|g" \
    -e "s|@DEB_ASSET@|$asset|g" \
    -e "s|@DEB_SHA256@|$(sha256sum "$deb" | cut -d' ' -f1)|g" \
    -e "s|@LICENSE_SHA256@|$(sha256sum "$license" | cut -d' ' -f1)|g" \
    "$here/PKGBUILD" > "$out/PKGBUILD"

if grep -q '@[A-Z0-9_]*@' "$out/PKGBUILD"; then
  echo "Doldurulmamış alan kaldı" >&2; exit 1
fi

# PKGBUILD bash'tir: alt kabukta kaynaklayıp değişkenleri .SRCINFO biçiminde yazar.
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

echo "Üretildi: $out/PKGBUILD $out/.SRCINFO"
