#!/usr/bin/env bash
# Kullanıcı modunda geçici OpenSSH sunucusu (root gerekmez). Kullanım:
#   sshd.sh start <dizin> [port] [sftp-server|internal-sftp]   -> <dizin>/env dosyasına bağlantı bilgisi yazar
#   sshd.sh stop  <dizin>
# Yalnız 127.0.0.1'i dinler; yalnız <dizin>/client_key ile anahtar doğrulaması kabul eder.
set -euo pipefail
cmd=${1:?start|stop}; dir=${2:?dizin}
mkdir -p "$dir"; dir=$(cd "$dir" && pwd)
case "$cmd" in
start)
  port=${3:-22622}; sub=${4:-sftp-server}
  [ -f "$dir/host_key" ] || ssh-keygen -q -t ed25519 -N '' -f "$dir/host_key"
  [ -f "$dir/client_key" ] || ssh-keygen -q -t ed25519 -N '' -f "$dir/client_key"
  cp "$dir/client_key.pub" "$dir/authorized_keys"; chmod 600 "$dir/authorized_keys"
  if [ "$sub" = internal-sftp ]; then subsys=internal-sftp; else subsys=/usr/lib/ssh/sftp-server; fi
  cat >"$dir/sshd_config" <<EOF
Port $port
ListenAddress 127.0.0.1
HostKey $dir/host_key
PidFile $dir/sshd.pid
AuthorizedKeysFile $dir/authorized_keys
PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
StrictModes no
Subsystem sftp $subsys
LogLevel DEBUG1
EOF
  /usr/bin/sshd -t -f "$dir/sshd_config"
  /usr/bin/sshd -D -e -f "$dir/sshd_config" 2>>"$dir/sshd.log" &
  echo $! >"$dir/sshd.bgpid"
  for _ in $(seq 50); do (exec 3<>/dev/tcp/127.0.0.1/$port) 2>/dev/null && break; sleep 0.1; done
  cat >"$dir/env" <<EOF
XAXA_BENCH_SSH=127.0.0.1:$port
XAXA_BENCH_USER=$(id -un)
XAXA_BENCH_KEY=$dir/client_key
EOF
  echo "sshd hazır: 127.0.0.1:$port ($subsys)";;
stop)
  [ -f "$dir/sshd.bgpid" ] && kill "$(cat "$dir/sshd.bgpid")" 2>/dev/null || true
  rm -f "$dir/sshd.bgpid";;
esac
