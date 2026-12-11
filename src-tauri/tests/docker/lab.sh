#!/usr/bin/env bash
# Local protocol lab (see compose.yml). Usage: ./lab.sh up | down | env | test | e2e
# test: every check, fail-fast, against the lab (started and always stopped again), with a summary per stage.
# e2e: the Rust e2e suite in parallel shards (needs a display and, for the lab tests, the `env` variables).
# Keys and the serial port pair live in $XAXA_LAB_DIR (default: .lab next to this script, git-ignored).
# up and down are idempotent: up recreates every container and the serial pair from scratch.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
XAXA_LAB_DIR=${XAXA_LAB_DIR:-$here/.lab}
export XAXA_LAB_DIR
compose() { docker compose -f "$here/compose.yml" "$@"; }

print_env() {
  cat <<VARS
export XAXA_E2E_SSH=127.0.0.1:2222
export XAXA_E2E_JUMP=127.0.0.1:2223
export XAXA_E2E_USER=xaxa
export XAXA_E2E_PASSWORD=test-password
export XAXA_E2E_KEY=$XAXA_LAB_DIR/id_ed25519
export XAXA_E2E_KEY_ENC=$XAXA_LAB_DIR/id_ed25519_enc
export XAXA_E2E_KEY_PASSPHRASE=test-passphrase
export XAXA_E2E_FTP=127.0.0.1:2121
export XAXA_E2E_FTPS=127.0.0.1:2990
export XAXA_E2E_TELNET=127.0.0.1:2323
export XAXA_E2E_DROPBEAR=127.0.0.1:2224
export XAXA_E2E_SSH_RSA_SHA1=127.0.0.1:2225
export XAXA_E2E_SSH_KEX_SHA1=127.0.0.1:2226
export XAXA_E2E_VSFTPD=127.0.0.1:2122
# The app opens ttyA; the test talks to it through ttyB (socat pty pair).
export XAXA_E2E_SERIAL=$XAXA_LAB_DIR/ttyA
export XAXA_E2E_SERIAL_PEER=$XAXA_LAB_DIR/ttyB
VARS
}

stop_serial() {
  [ -f "$XAXA_LAB_DIR/socat.pid" ] && kill "$(cat "$XAXA_LAB_DIR/socat.pid")" 2>/dev/null || true
  rm -f "$XAXA_LAB_DIR/socat.pid" "$XAXA_LAB_DIR/ttyA" "$XAXA_LAB_DIR/ttyB"
}

start_serial() {
  command -v socat >/dev/null || { echo "socat is required for the serial pair" >&2; return 1; }
  setsid socat pty,raw,echo=0,link="$XAXA_LAB_DIR/ttyA" pty,raw,echo=0,link="$XAXA_LAB_DIR/ttyB" \
    </dev/null >/dev/null 2>&1 &
  echo $! > "$XAXA_LAB_DIR/socat.pid"
  for _ in $(seq 50); do
    [ -e "$XAXA_LAB_DIR/ttyA" ] && [ -e "$XAXA_LAB_DIR/ttyB" ] && return 0
    sleep 0.1
  done
  echo "serial pair did not appear" >&2
  return 1
}

up() {
  mkdir -p "$XAXA_LAB_DIR"
  local k=$XAXA_LAB_DIR
  [ -f "$k/id_ed25519" ] || ssh-keygen -q -t ed25519 -N '' -f "$k/id_ed25519"
  [ -f "$k/id_ed25519_enc" ] || ssh-keygen -q -t ed25519 -N 'test-passphrase' -f "$k/id_ed25519_enc"
  cat "$k/id_ed25519.pub" "$k/id_ed25519_enc.pub" > "$k/authorized_keys"
  chmod 644 "$k/authorized_keys"
  # Build first: jump and telnet reuse the images built for sshd and ftp.
  compose build -q
  compose up -d --force-recreate --remove-orphans --wait --wait-timeout 90
  stop_serial
  start_serial
}

down() {
  compose down --remove-orphans --timeout 2
  stop_serial
}

# X client tests (and the UI tests) get their own Xvfb display when xvfb-run exists, like CI.
# -noreset: otherwise Xvfb resets when xauth disconnects and drops the cookie the X11 tests just generated.
headless() {
  if command -v xvfb-run >/dev/null; then
    env -u WAYLAND_DISPLAY xvfb-run -a --server-args="-screen 0 1920x1080x24 -noreset" "$@"
  else
    "$@"
  fi
}

# Rust e2e in parallel shards of one test binary; each shard is serial (the tests share per-process state:
# app, env vars, speed limits, vault). e2e::lab stays in one shard (one serial pty pair, FTP passive port ranges).
# Sequential equivalent: cargo test --lib e2e -- --ignored --skip e2e::bench --test-threads=1
e2e_shards=(
  "e2e::files::ftp_ e2e::files::sftp_recursive_ e2e::files::sftp_folder_speed_"
  "e2e::files:: --skip e2e::files::ftp_ --skip e2e::files::sftp_recursive_ --skip e2e::files::sftp_folder_speed_"
  "e2e::conn e2e::faults"
  "e2e --skip e2e::files --skip e2e::conn --skip e2e::faults"
)
run_e2e() {
  local src bin logs shard i rc=0 pids=()
  src=$(cd "$here/../.." && pwd)
  bin=$(cargo test --manifest-path "$src/Cargo.toml" --lib --no-run --message-format=json \
    | grep -o '"executable":"[^"]*"' | cut -d'"' -f4)
  [ -x "$bin" ] || { echo "test binary not found" >&2; return 1; }
  cd "$src"
  # Every e2e test runs in exactly one shard.
  list() { "$bin" --list --ignored --skip e2e::bench "$@" | grep ': test$' | sort; }
  # shellcheck disable=SC2086 # a shard is a list of test filters
  if ! diff <(list e2e) <(for shard in "${e2e_shards[@]}"; do list $shard; done | sort); then
    echo "e2e shards do not cover every test exactly once (diff above: < missing, > duplicated)" >&2
    return 1
  fi
  logs=$(mktemp -d)
  for i in "${!e2e_shards[@]}"; do
    # shellcheck disable=SC2086 # a shard is a list of test filters
    "$bin" --ignored --test-threads=1 --skip e2e::bench ${e2e_shards[$i]} >"$logs/$i.log" 2>&1 &
    pids+=($!)
  done
  for i in "${!pids[@]}"; do
    if wait "${pids[$i]}"; then
      echo "=== shard $i (${e2e_shards[$i]}): PASS"
      grep '^test result' "$logs/$i.log"
    else
      rc=1
      echo "=== shard $i (${e2e_shards[$i]}): FAIL"
      cat "$logs/$i.log"
    fi
  done
  rm -rf "$logs"
  return "$rc"
}

summary=()
# Runs one stage in a subshell with errexit in force (an `if` around it would switch errexit off).
stage() {
  local name=$1 start=$SECONDS rc
  shift
  echo "=== $name"
  set +e
  (set -e; "$@")
  rc=$?
  set -e
  if [ "$rc" -eq 0 ]; then
    summary+=("PASS     $name ($((SECONDS - start))s)")
  else
    summary+=("FAIL     $name ($((SECONDS - start))s)")
    print_summary
    exit 1
  fi
}
print_summary() {
  echo "=== summary"
  printf '%s\n' "${summary[@]}"
}

ui_e2e() {
  # Single instance (D-Bus, not isolated by the tests): a running app takes over the test build, which exits
  # at once and leaves the WebDriver session waiting.
  if pgrep -x xaxa-terminal >/dev/null; then
    echo "another xaxa-terminal is running (pid $(pgrep -x xaxa-terminal | tr '\n' ' ')): close it first" >&2
    return 1
  fi
  cd "$root"
  npm run tauri build -- --debug --no-bundle
  # Same limit as the CI job (timeout-minutes: 10), so a stuck session fails instead of hanging.
  headless timeout -k 10 600 node --test --test-reporter=spec e2e-ui/
}

run_tests() {
  local root src
  root=$(cd "$here/../../.." && pwd)
  src=$root/src-tauri
  local total=$SECONDS
  stage "clippy" cargo clippy --manifest-path "$src/Cargo.toml" --all-targets -- -D warnings
  stage "cargo test --lib" cargo test --manifest-path "$src/Cargo.toml" --lib
  stage "svelte-check" npm --prefix "$root" run check
  stage "vitest" npm --prefix "$root" test
  trap 'down >/dev/null 2>&1 || true' EXIT
  stage "lab up" up
  eval "$(print_env)"
  stage "Rust e2e (in-process + lab)" headless "$here/lab.sh" e2e
  local driver=${TAURI_DRIVER:-$HOME/.cargo/bin/tauri-driver}
  if [ ! -x "$driver" ]; then
    summary+=("SKIPPED  UI e2e (tauri-driver not found at $driver)")
  elif ! command -v WebKitWebDriver >/dev/null; then
    summary+=("SKIPPED  UI e2e (WebKitWebDriver not found)")
  else
    stage "UI e2e" ui_e2e
  fi
  stage "lab down" down
  trap - EXIT
  print_summary
  echo "total $((SECONDS - total))s"
}

case "${1:-up}" in
# Build and compose output go to stderr so that `eval "$(lab.sh up)"` sees only the exports.
up) up >&2 && print_env ;;
down) down ;;
env) print_env ;;
test) run_tests ;;
e2e) run_e2e ;;
*) echo "usage: $0 up | down | env | test | e2e" >&2; exit 2 ;;
esac
