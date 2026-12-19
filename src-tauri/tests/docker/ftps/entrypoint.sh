#!/bin/sh
# Usage: entrypoint.sh good | bad-data
set -eu
mode=${1:-good}
certs=/tmp/ftps-certs
mkdir -p "$certs"
gen() {
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=localhost" \
    -keyout "$certs/$1.key" -out "$certs/$1.crt" >/dev/null 2>&1
}
case "$mode" in
  good)
    gen control
    exec python3 /usr/local/bin/server.py --port 2991 --root /data \
      --cert "$certs/control.crt" --key "$certs/control.key"
    ;;
  bad-data)
    gen control
    gen data
    exec python3 /usr/local/bin/server.py --port 2992 --root /data \
      --cert "$certs/control.crt" --key "$certs/control.key" \
      --data-cert "$certs/data.crt" --data-key "$certs/data.key"
    ;;
  *)
    echo "unknown mode: $mode" >&2
    exit 2
    ;;
esac
