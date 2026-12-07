#!/usr/bin/env bash
# Temporary user-mode OpenSSH server (no root needed). Usage: sshd-up.sh <dir> [port]
# Output: <dir>/client_key (fake ed25519), <dir>/sshd.pid, <dir>/known_hosts, <dir>/ssh_config
set -euo pipefail
D=$(realpath -m "${1:?dizin}"); PORT=${2:-22022}
mkdir -p "$D"; chmod 700 "$D"
[ -f "$D/host_ed25519" ] || ssh-keygen -q -t ed25519 -N '' -f "$D/host_ed25519" -C bench-host
[ -f "$D/client_key" ] || ssh-keygen -q -t ed25519 -N '' -f "$D/client_key" -C bench-client
cp "$D/client_key.pub" "$D/authorized_keys"
cat > "$D/sshd_config" <<CFG
Port $PORT
ListenAddress 127.0.0.1
HostKey $D/host_ed25519
PidFile $D/sshd.pid
AuthorizedKeysFile $D/authorized_keys
PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
StrictModes no
PermitTTY yes
Compression no
LogLevel ERROR
CFG
echo "[127.0.0.1]:$PORT $(cat "$D/host_ed25519.pub")" > "$D/known_hosts"
cat > "$D/ssh_config" <<CFG
Host bench
  HostName 127.0.0.1
  Port $PORT
  User $(id -un)
  IdentityFile $D/client_key
  IdentitiesOnly yes
  UserKnownHostsFile $D/known_hosts
  StrictHostKeyChecking yes
  ControlMaster no
  ControlPath none
CFG
[ -f "$D/sshd.pid" ] && kill "$(cat "$D/sshd.pid")" 2>/dev/null || true
/usr/bin/sshd -D -f "$D/sshd_config" -E "$D/sshd.log" & 
for _ in $(seq 50); do ssh -F "$D/ssh_config" -o BatchMode=yes bench true 2>/dev/null && { echo "sshd ready: 127.0.0.1:$PORT"; exit 0; }; sleep 0.1; done
echo "sshd did not start; see $D/sshd.log" >&2; exit 1
