#!/usr/bin/env bash
# Exposes the loopback-only protocol lab to the libvirt Windows VM (192.168.122.1) while tests run.
# Run on the Linux host with the lab already up (`src-tauri/tests/docker/lab.sh up`).
# Requires socat. Stop with Ctrl+C. Do not expose these test servers beyond the VM bridge.
# Usage: lab-relay.sh [bind_address] [ports...]
set -euo pipefail

bind=${1:-192.168.122.1}
shift || true
ports=("$@")
if ((${#ports[@]} == 0)); then
  # Control ports plus the passive data ranges of ProFTPD/vsftpd/pyftpdlib.
  ports=(2222 2223 2224 2225 2226 2121 2122 2990 2991 2992 2323 3390 5900 9000 8080)
  for port in $(seq 30000 30080); do ports+=("$port"); done
fi
command -v socat >/dev/null || { echo "socat is required" >&2; exit 2; }

pids=()
relay_ports=()
cleanup() {
  for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done
}
trap cleanup EXIT INT TERM
for port in "${ports[@]}"; do
  socat "TCP-LISTEN:${port},bind=${bind},fork,reuseaddr" "TCP:127.0.0.1:${port}" &
  pids+=($!)
  relay_ports+=("$port")
  echo "relaying ${bind}:${port} -> 127.0.0.1:${port}"
done

# Background `wait` without a pid returns 0, so monitor the children explicitly and fail if any dies.
while :; do
  for i in "${!pids[@]}"; do
    pid=${pids[$i]}
    if ! kill -0 "$pid" 2>/dev/null; then
      set +e
      wait "$pid"
      rc=$?
      set -e
      echo "relay for port ${relay_ports[$i]} exited (status $rc)" >&2
      exit $((rc == 0 ? 1 : rc))
    fi
  done
  sleep 0.5
done
