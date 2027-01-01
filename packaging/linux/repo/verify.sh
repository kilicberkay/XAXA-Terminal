#!/usr/bin/env bash
# Installs xaxa-terminal from a built site in clean distribution containers, signature checks on.
# Usage: verify.sh <site dir> <base URL it was built for> [image...]
set -euo pipefail

site=$(cd "$1" && pwd) base=${2%/}
shift 2
images=("$@")
(( ${#images[@]} )) || images=(debian:12 ubuntu:22.04 ubuntu:24.04 fedora:latest opensuse/tumbleweed)

logs=$(mktemp -d)
python3 -u -m http.server --bind 127.0.0.1 --directory "$site" 0 > "$logs/server" 2>&1 &
server=$!
trap 'kill "$server"; rm -rf "$logs"' EXIT
for _ in $(seq 50); do
  port=$(sed -nE 's/.* port ([0-9]+) .*/\1/p' "$logs/server")
  [[ -n $port ]] && break
  sleep 0.1
done
[[ -n $port ]] || { cat "$logs/server" >&2; exit 1; }

pids=()
for image in "${images[@]}"; do
  # The published files are used as they are; only the address points at the local server.
  docker run --rm --network host -v "$site:/site:ro" -e BASE="$base" -e LOCAL="http://127.0.0.1:$port" "$image" bash -euc '
    conf() { sed "s|$BASE|$LOCAL|g" "/site/xaxa-terminal.$1" > "$2/xaxa-terminal.$1"; }
    if command -v apt-get >/dev/null; then
      conf sources /etc/apt/sources.list.d
      apt-get update -qq -o APT::Update::Error-Mode=any
      DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends xaxa-terminal
      dpkg -s xaxa-terminal | grep -E "^(Status|Version)"
    elif command -v dnf >/dev/null; then
      conf repo /etc/yum.repos.d
      dnf install -y -q --setopt=install_weak_deps=False xaxa-terminal
      rpm -q xaxa-terminal
    else
      conf repo /etc/zypp/repos.d
      zypper --non-interactive --gpg-auto-import-keys refresh
      zypper --non-interactive install --no-recommends xaxa-terminal
      rpm -q xaxa-terminal
    fi
    test -x /usr/bin/xaxa-terminal
    if ldd /usr/bin/xaxa-terminal | grep "not found"; then exit 1; fi' > "$logs/${image//[:\/]/_}" 2>&1 &
  pids+=($!)
done

failed=0
for i in "${!images[@]}"; do
  log=$logs/${images[i]//[:\/]/_}
  if wait "${pids[i]}"; then
    echo "ok: ${images[i]}: $(grep -E '^(Version: |xaxa-terminal-[0-9])' "$log" | tail -n1)"
  else
    failed=1
    echo "::error::${images[i]}: installation from the repository failed"
    tail -n 40 "$log"
  fi
done
exit "$failed"
