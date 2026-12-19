#!/usr/bin/env bash
# Interleaved (ABAB...) measurement: in each round every tool transfers every case once; the whole run is under a shared lock.
# Usage: compare.sh <rounds> <case,case> <out.jsonl> <x|o>:<label>[:<binary>] ... [-- port]
# NOTE: current x: bench_sftp_transfer is self-contained (in-process server + self-generated data under
# TMPDIR); it shares neither $X/data nor sshd/PORT with o: OpenSSH. Case names are translated, and
# zero-*/small100 fail fast in run-xaxa.sh; tree/small1000 datasets are not identical on the two legs.
#   x:<label>:<xaxa test binary>   o:<label>  (OpenSSH sftp, NOT FileZilla)
# Environment: X (work root; default scratchpad/xfer), PORT (default from sshd/env; change it for the proxy)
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
