#!/usr/bin/env bash
# Builds the static site with the signed apt and rpm repositories.
# Signs with the only secret key in GNUPGHOME. Needs apt-utils, createrepo-c, gnupg and rpm.
# Usage: build.sh <dir with .deb/.rpm files> <output dir> <public base URL>
set -euo pipefail

[[ $# -eq 3 ]] || { echo "Usage: $0 <packages> <output> <base URL>" >&2; exit 2; }
packages=$1 out=$2 base=${3%/}
shopt -s nullglob
debs=("$packages"/*_amd64.deb) rpms=("$packages"/*.x86_64.rpm)
(( ${#debs[@]} && ${#rpms[@]} )) || { echo "No .deb or .rpm in $packages" >&2; exit 2; }
[[ ! -e $out ]] || { echo "Output exists: $out" >&2; exit 2; }

mapfile -t keys < <(gpg --batch --with-colons --list-secret-keys | awk -F: '$1=="sec"{s=1} $1=="fpr"&&s{print $10; s=0}')
(( ${#keys[@]} == 1 )) || { echo "Expected one secret key, found ${#keys[@]}" >&2; exit 1; }
key=${keys[0]}
sign() { gpg --batch --yes --pinentry-mode loopback --passphrase '' --digest-algo SHA512 -u "$key" "$@"; }

mkdir -p "$out/apt/pool" "$out/rpm"
cp "${debs[@]}" "$out/apt/pool/"
cp "${rpms[@]}" "$out/rpm/"
gpg --batch --armor --export "$key" > "$out/xaxa-terminal.asc"

# --- apt ---
(
  cd "$out/apt"
  bin=main/binary-amd64
  mkdir -p "dists/stable/$bin"
  apt-ftparchive --arch amd64 packages pool > "dists/stable/$bin/Packages"
  gzip -9nk "dists/stable/$bin/Packages"
  # By-hash: a client that got a new Release still finds the matching index while the CDN serves an old Packages.
  mkdir "dists/stable/$bin/by-hash" "dists/stable/$bin/by-hash/SHA256"
  for f in Packages Packages.gz; do
    cp "dists/stable/$bin/$f" "dists/stable/$bin/by-hash/SHA256/$(sha256sum "dists/stable/$bin/$f" | cut -d' ' -f1)"
  done
  release=$(mktemp)
  apt-ftparchive \
    -o APT::FTPArchive::Release::Origin='XAXA Terminal' \
    -o APT::FTPArchive::Release::Label='XAXA Terminal' \
    -o APT::FTPArchive::Release::Suite=stable \
    -o APT::FTPArchive::Release::Codename=stable \
    -o APT::FTPArchive::Release::Architectures=amd64 \
    -o APT::FTPArchive::Release::Components=main \
    -o APT::FTPArchive::Release::Acquire-By-Hash=yes \
    release dists/stable > "$release"
  install -m 644 "$release" dists/stable/Release
  rm "$release"
  sign --clearsign -o dists/stable/InRelease dists/stable/Release
  sign --armor --detach-sign -o dists/stable/Release.gpg dists/stable/Release
)

# One file adds the repository: the key is inside it (apt 2.3.10+, Ubuntu 22.04 / Debian 12).
{
  printf 'Types: deb\nURIs: %s/apt\nSuites: stable\nComponents: main\nArchitectures: amd64\nSigned-By:\n' "$base"
  sed -e 's/^$/./' -e 's/^/ /' "$out/xaxa-terminal.asc"
} > "$out/xaxa-terminal.sources"

# --- rpm ---
# The release asset is unsigned; only this copy is signed, so its checksum differs from SHA256SUMS.txt.
rpmsign --define "_gpg_name $key" --define '_gpg_digest_algo sha512' --addsign "$out"/rpm/*.rpm >/dev/null
rpmdb=$(mktemp -d)
rpm --dbpath "$rpmdb" --import "$out/xaxa-terminal.asc"
for f in "$out"/rpm/*.rpm; do
  result=$(rpm --dbpath "$rpmdb" -K "$f")
  [[ $result == *"digests signatures OK" ]] || { echo "Not signed: $result" >&2; exit 1; }
done
rm -rf "$rpmdb"
createrepo_c --quiet "$out/rpm"
sign --armor --detach-sign -o "$out/rpm/repodata/repomd.xml.asc" "$out/rpm/repodata/repomd.xml"
cat > "$out/xaxa-terminal.repo" <<REPO
[xaxa-terminal]
name=XAXA Terminal
baseurl=$base/rpm
enabled=1
gpgcheck=1
repo_gpgcheck=1
gpgkey=$base/xaxa-terminal.asc
REPO

fingerprint=$(sed -E 's/.{4}/& /g; s/ $//' <<<"$key")
cat > "$out/index.html" <<HTML
<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>XAXA Terminal: Linux repositories</title>
<style>body{max-width:52rem;margin:3rem auto;padding:0 1rem;font:16px/1.5 system-ui,sans-serif;color-scheme:light dark}pre{overflow-x:auto;padding:1rem;border:1px solid #8886;border-radius:8px}</style>
<h1>XAXA Terminal: Linux repositories</h1>
<p>Add the repository once; your system's updates then include <a href="https://github.com/kilicberkay/XAXA-Terminal">XAXA Terminal</a>. 64-bit Intel/AMD only.</p>
<h2>Debian 12+ / Ubuntu 22.04+</h2>
<pre>sudo wget -O /etc/apt/sources.list.d/xaxa-terminal.sources $base/xaxa-terminal.sources
sudo apt update
sudo apt install xaxa-terminal</pre>
<h2>Fedora</h2>
<pre>sudo curl -fLo /etc/yum.repos.d/xaxa-terminal.repo $base/xaxa-terminal.repo
sudo dnf install xaxa-terminal</pre>
<h2>openSUSE</h2>
<pre>sudo zypper addrepo $base/xaxa-terminal.repo
sudo zypper install xaxa-terminal</pre>
<p>Signing key: <a href="xaxa-terminal.asc">xaxa-terminal.asc</a>, fingerprint <code>$fingerprint</code></p>
</html>
HTML
echo "Built $out: ${#debs[@]} deb, ${#rpms[@]} rpm, key $key"
