#!/usr/bin/env bash
# Dönüşümlü (ABAB...) ölçüm: her turda her araç her durumu bir kez aktarır; tüm koşu ortak kilit altında.
# Kullanım: compare.sh <tur> <case,case> <out.jsonl> <x|o>:<etiket>[:<ikili>] ... [-- port]
#   x:<etiket>:<xaxa test ikilisi>   o:<etiket>  (OpenSSH sftp, FileZilla DEĞİL)
# Ortam: X (iş kökü; varsayılan scratchpad/xfer), PORT (varsayılan sshd/env içindeki; vekil için değiştirin)
set -euo pipefail
B=$(cd "$(dirname "$0")" && pwd)
X=${X:-<scratch>/xfer}
LOCK=${LOCK:-<scratch>/bench.lock}
rounds=${1:?}; cases=${2:?}; out=${3:?}; shift 3
port=${PORT:-}
run() {
  for r in $(seq "$rounds"); do
    for spec in "$@"; do
      IFS=: read -r kind label bin <<<"$spec"
      if [ "$kind" = x ]; then
        "$B/run-xaxa.sh" "$bin" "$X/sshd/env" "$X/data" "$X/work-$label" "$cases" 1 "$out" "$label" "$port" >/dev/null
      else
        python3 "$B/run_openssh.py" --env "$X/sshd/env" --data "$X/data" --work "$X/work-$label" --cases "$cases" \
          --reps 1 --out "$out" --label "$label" ${port:+--port-override "$port"} 2>/dev/null
      fi
      echo "tur $r $label bitti" >&2
    done
  done
}
export -f run; export B X out cases rounds port
flock "$LOCK" bash -c 'run "$@"' _ "$@"
