#!/usr/bin/env bash
# Transfer dataset. Usage: make-dataset.sh <dir> [sizes, default "1 10 100 1024" MiB]
# rand-<N>M.bin: incompressible (/dev/urandom), zero-<N>M.bin: compressible.
# small100/, small1000/: 1-64 KiB random files; tree/: nested tree (including Unicode names).
# SHA256SUMS: digests of all files (verify: cd <dizin> && sha256sum -c --quiet SHA256SUMS).
set -euo pipefail
dir=${1:?dizin}; sizes=${2:-"1 10 100 1024"}
mkdir -p "$dir"; cd "$dir"
for n in $sizes; do
  [ -f "rand-${n}M.bin" ] || head -c "$((n * 1048576))" /dev/urandom >"rand-${n}M.bin"
  [ -f "zero-${n}M.bin" ] || head -c "$((n * 1048576))" /dev/zero >"zero-${n}M.bin"
  # bench_sftp_transfer generates cases named rand-<N>M (no .bin) and rand-1G for 1024 MiB.
  if [ "$n" = 1024 ]; then canon=rand-1G; else canon="rand-${n}M"; fi
  [ -e "$canon" ] || ln "rand-${n}M.bin" "$canon"
done
small() { # <dir> <count>
  [ -d "$1" ] && return; mkdir -p "$1"
  for i in $(seq -w 1 "$2"); do head -c $(( (RANDOM % 64 + 1) * 1024 )) /dev/urandom >"$1/f$i.dat"; done
}
small small100 100
small small1000 1000
if [ ! -d tree ]; then
  for a in a b c; do for b in 1 2 3; do for c in x y; do
    d="tree/$a/$b/$c"; mkdir -p "$d"
    for i in 1 2 3 4; do head -c $(( (RANDOM % 256 + 1) * 1024 )) /dev/urandom >"$d/n$i.bin"; done
  done; done; done
  mkdir -p "tree/ünïcödé/日本語/Ελληνικά"
  for n in "çğıöşü.txt" "файл.bin" "文件 名.dat" "emoji-🚀.bin" "space and 'quote'.txt"; do
    head -c 70000 /dev/urandom >"tree/ünïcödé/日本語/Ελληνικά/$n"; head -c 5000 /dev/urandom >"tree/ünïcödé/$n"
  done
fi
find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum >SHA256SUMS
echo "veri seti: $dir ($(du -sh . | cut -f1))"
