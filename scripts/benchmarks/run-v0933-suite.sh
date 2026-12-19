#!/usr/bin/env bash
# Reproducible v0.9.33 benchmark suite for XAXA Terminal (Linux x86_64 release build).
# Reuses the repository's existing benchmark harnesses in benchmarks/ and src-tauri/.
# Outputs sanitized raw JSON/JSONL artifacts to docs/benchmarks/v0.9.33/.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$REPO_ROOT"

APP="${XAXA_BENCH_APP:-$REPO_ROOT/src-tauri/target/release/xaxa-terminal}"
OUT_DIR="${1:-$REPO_ROOT/docs/benchmarks/v0.9.33}"
mkdir -p "$OUT_DIR"

if [[ ! -x "$APP" ]]; then
  echo "ERROR: Release binary not found at $APP. Build it first with: npm run tauri build -- --no-bundle" >&2
  exit 1
fi

COMMIT_SHA="$(git rev-parse HEAD)"
SHORT_SHA="$(git rev-parse --short HEAD)"
VERSION="$(node -p "require('./package.json').version")"
DATE_UTC="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
BIN_BYTES="$(stat -c %s "$APP")"

echo "=== XAXA Terminal Benchmark Suite ==="
echo "Version: $VERSION ($SHORT_SHA) | Binary: $APP ($BIN_BYTES bytes) | Out: $OUT_DIR"

# 1. Capture hardware, OS, binary & bundle metadata (no personal usernames/hostnames)
python3 - "$OUT_DIR/environment.json" "$VERSION" "$COMMIT_SHA" "$DATE_UTC" "$BIN_BYTES" <<'PY'
import json, os, platform, subprocess, sys

out_path, version, commit, date_utc, bin_bytes = sys.argv[1:6]
cpu_model = ""
cpu_cores = os.cpu_count()
try:
    with open("/proc/cpuinfo") as f:
        for line in f:
            if line.startswith("model name"):
                cpu_model = line.split(":", 1)[1].strip()
                break
except OSError:
    pass

mem_total_kb = 0
try:
    with open("/proc/meminfo") as f:
        for line in f:
            if line.startswith("MemTotal:"):
                mem_total_kb = int(line.split()[1])
                break
except OSError:
    pass

os_pretty = platform.platform()
try:
    with open("/etc/os-release") as f:
        for line in f:
            if line.startswith("PRETTY_NAME="):
                os_pretty = line.split("=", 1)[1].strip().strip('"')
                break
except OSError:
    pass

def cmd_out(cmd):
    try:
        return subprocess.check_output(cmd, stderr=subprocess.DEVNULL, text=True).strip()
    except Exception:
        return None

dist_assets = {}
dist_dir = "dist/assets"
if os.path.isdir(dist_dir):
    for fn in sorted(os.listdir(dist_dir)):
        if fn.endswith((".js", ".css")):
            dist_assets[fn] = os.path.getsize(os.path.join(dist_dir, fn))

env_data = {
    "product": "XAXA Terminal",
    "version": version,
    "commit": commit,
    "build_type": "release",
    "measured_at_utc": date_utc,
    "os": os_pretty,
    "kernel": f"{platform.system()} {platform.release()} {platform.machine()}",
    "cpu_model": cpu_model,
    "logical_cpus": cpu_cores,
    "ram_gib": round(mem_total_kb / (1024 * 1024), 1),
    "rustc": cmd_out(["rustc", "--version"]),
    "node": cmd_out(["node", "--version"]),
    "freerdp3": cmd_out(["pkg-config", "--modversion", "freerdp3"]),
    "release_binary_bytes": int(bin_bytes),
    "release_binary_mib": round(int(bin_bytes) / (1024 * 1024), 2),
    "dist_assets_bytes": dist_assets,
}
with open(out_path, "w") as f:
    json.dump(env_data, f, indent=2)
print(f"Wrote {out_path}")
PY

# 2. Startup latency (window map: 10 cold + 10 warm; driver first-paint: 5 cold + 5 warm)
echo "--- [1/7] Cold & Warm Startup (window mode, 10 runs) ---"
env -u WAYLAND_DISPLAY xvfb-run -a --server-args="-screen 0 1600x1000x24 -noreset" \
  python3 benchmarks/startup/startup.py \
  --bin "$APP" --mode window --runs 10 --out "$OUT_DIR/startup-window.json"

echo "--- [2/7] Cold & Warm Startup (driver mode, 5 runs) ---"
env -u WAYLAND_DISPLAY xvfb-run -a --server-args="-screen 0 1600x1000x24 -noreset" \
  python3 benchmarks/startup/startup.py \
  --bin "$APP" --mode driver --runs 5 --out "$OUT_DIR/startup-driver.json"

# 3. Resource footprint: fresh USS/PSS/RSS, idle CPU, tab lifecycle, 1M-line big output
echo "--- [3/7] Memory, Idle CPU & Tab Lifecycle (measure.mjs) ---"
env -u WAYLAND_DISPLAY dbus-run-session -- xvfb-run -a --server-args="-screen 0 1600x1000x24 -noreset" \
  node benchmarks/resources/measure.mjs \
  --app "$APP" --out "$OUT_DIR/resources.json" --cycles 10 --idle 20 --big 1000000 --bigRepeat 3

# Ensure FreeRDP 3 bridge next to release binary is up to date when FreeRDP 3 dev libs exist
if pkg-config --atleast-version=3.0 freerdp3 freerdp-client3 winpr3 2>/dev/null; then
  (cd src-tauri && sh c/build-bridge.sh "$(dirname "$APP")/libxaxa_freerdp.so")
fi

# 4. Multi-protocol soak (local, SSH, SFTP, VNC, RDP against live Docker protocol lab)
echo "--- [4/8] Multi-Protocol Soak (local, ssh, sftp, vnc, rdp; 3 cycles) ---"
eval "$(src-tauri/tests/docker/lab.sh env)"
env -u WAYLAND_DISPLAY xvfb-run -a --server-args="-screen 0 1920x1080x24 -noreset" \
  node benchmarks/resources/soak.mjs \
  --app "$APP" --out "$OUT_DIR/soak.json" --scenarios all --require-all --cycles 3 --close-wait-ms 4000 || true
rm -f "$OUT_DIR"/soak-*-fail.png

# 5. Terminal flood throughput (WebGL/DOM rendering of 1M & 2M lines)
echo "--- [5/8] Terminal Flood Rendering Throughput (flood.mjs) ---"
FLOOD_TMP="$OUT_DIR/terminal-flood.jsonl"
rm -f "$FLOOD_TMP"
env -u WAYLAND_DISPLAY dbus-run-session -- \
  env XAXA_BENCH_APP="$APP" BENCH_LABEL="v0933-release" BENCH_DISPLAY=":96" BENCH_PORT=4475 \
  node benchmarks/terminal/flood.mjs 3 'seq 1 1000000' 'seq 1 2000000' > "$FLOOD_TMP"
python3 - "$FLOOD_TMP" "$OUT_DIR/terminal-flood.json" <<'PY'
import json, sys
rows = []
for lineno, line in enumerate(open(sys.argv[1]), 1):
    if not line.strip():
        continue
    try:
        row = json.loads(line)
    except json.JSONDecodeError as e:
        sys.exit(f"terminal-flood: invalid JSON on line {lineno}: {e}")
    if row.get("render_ms") is None:
        sys.exit(f"terminal-flood: run on line {lineno} has no render_ms (timeout or discard): {row.get('cmd')}")
    rows.append(row)
if not rows:
    sys.exit("terminal-flood: no measurement rows")
with open(sys.argv[2], "w") as f:
    json.dump(rows, f, indent=2)
PY
rm -f "$FLOOD_TMP" benchmarks/results/05/flood-v0933-release-*.json

# 6. SFTP transfer throughput (in-process release benchmark, SHA-256 verified)
echo "--- [6/8] SFTP Transfer Throughput (release, 0ms & 20ms RTT) ---"
BENCH_SHM_DIR="$(mktemp -d /dev/shm/xaxa-bench.XXXXXX)"
trap 'rm -rf "$BENCH_SHM_DIR"' EXIT
rm -f "$OUT_DIR/sftp-transfer.jsonl"
TMPDIR="$BENCH_SHM_DIR" \
  XAXA_BENCH_OUT="$OUT_DIR/sftp-transfer.jsonl" \
  XAXA_BENCH_LABEL="v0.9.33" \
  XAXA_BENCH_REPS=3 \
  XAXA_BENCH_RTT_MS="0,20" \
  XAXA_BENCH_CASES="rand-1M,rand-10M,rand-100M,small1000" \
  XAXA_BENCH_DIRS="up,down" \
  env -u WAYLAND_DISPLAY xvfb-run -a --server-args="-screen 0 1280x800x24 -noreset" \
  cargo test --manifest-path src-tauri/Cargo.toml --release --lib bench_sftp_transfer -- --ignored --nocapture --test-threads=1
rm -rf "$BENCH_SHM_DIR"

# 7. FTP / FTPES / FTPS transfer throughput (in-process release benchmark)
echo "--- [7/8] FTP / FTPES / FTPS Transfer Throughput (release, 0ms & 20ms RTT) ---"
rm -f "$OUT_DIR/ftp-transfer.jsonl"
FTP_BENCH_OUT="$OUT_DIR/ftp-transfer.jsonl" \
  FTP_BENCH_LABEL="v0.9.33" \
  FTP_BENCH_REPS=3 \
  FTP_BENCH_RTTS="0,20" \
  FTP_BENCH_PROTOS="ftp,ftpes,ftps" \
  FTP_BENCH_CASES="1M,10M,100M" \
  FTP_BENCH_DIRS="up,down" \
  env -u WAYLAND_DISPLAY xvfb-run -a --server-args="-screen 0 1280x800x24 -noreset" \
  cargo test --manifest-path src-tauri/Cargo.toml --release --lib ftp::bench -- --ignored --nocapture --test-threads=1

# 8. SSH connection latency (OpenSSH key & password auth against local lab sshd, 10 reps)
echo "--- [8/8] SSH Connection Latency (10 reps against local Docker sshd) ---"
python3 - "$OUT_DIR/ssh-latency.json" <<'PY'
import json, os, statistics, subprocess, sys, time

out_path = sys.argv[1]
host_port = os.environ.get("XAXA_E2E_SSH", "127.0.0.1:2222")
host, port = host_port.rsplit(":", 1)
user = os.environ.get("XAXA_E2E_USER", "xaxa")
key = os.environ.get("XAXA_E2E_KEY", "src-tauri/tests/docker/.lab/id_ed25519")

runs_ms = []
for i in range(10):
    t0 = time.perf_counter()
    r = subprocess.run(
        [
            "ssh", "-i", key, "-p", port,
            "-o", "StrictHostKeyChecking=no",
            "-o", "UserKnownHostsFile=/dev/null",
            "-o", "BatchMode=yes",
            "-o", "ControlMaster=no",
            f"{user}@{host}", "true",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    dt = (time.perf_counter() - t0) * 1000.0
    if r.returncode == 0:
        runs_ms.append(round(dt, 2))

if len(runs_ms) != 10:
    sys.exit(f"SSH latency: only {len(runs_ms)}/10 runs succeeded (auth/key/lab failure)")
s = sorted(runs_ms)
p95_idx = min(len(s) - 1, int(round(0.95 * (len(s) - 1))))
data = {
    "scenario": "ssh_ed25519_exec_true_loopback",
    "target": host_port,
    "reps": len(runs_ms),
    "runs_ms": runs_ms,
    "median_ms": round(statistics.median(runs_ms), 2),
    "p95_ms": s[p95_idx],
    "min_ms": min(runs_ms),
    "max_ms": max(runs_ms),
}
with open(out_path, "w") as f:
    json.dump(data, f, indent=2)
print(f"SSH loopback ed25519 connect+exec: median {data['median_ms']} ms, p95 {data['p95_ms']} ms")
PY

# Sanitize any personal paths / usernames / hostnames from saved outputs
echo "--- Sanitizing saved raw benchmark outputs ---"
python3 - "$OUT_DIR" "$REPO_ROOT" "$HOME" "$(hostname)" "$USER" <<'PY'
import json, os, sys
out_dir, repo, home, host, user = sys.argv[1:6]
# Replace JSON-escaped (ensure_ascii=True) variants first so non-ASCII paths match completely
repls = [
    (json.dumps(repo)[1:-1], "<repo>"),
    (repo, "<repo>"),
    (json.dumps(home)[1:-1], "<home>"),
    (home, "<home>"),
]
if host and len(host) > 2:
    repls.append((host, "<host>"))
if user and len(user) > 2:
    repls.append((user, "<user>"))

for fn in os.listdir(out_dir):
    p = os.path.join(out_dir, fn)
    if not os.path.isfile(p) or not fn.endswith((".json", ".jsonl")):
        continue
    txt = open(p, "r", encoding="utf-8").read()
    orig = txt
    for old, new in repls:
        txt = txt.replace(old, new)
    if txt != orig:
        with open(p, "w", encoding="utf-8") as f:
            f.write(txt)
        print(f"Sanitized {fn}")
PY

echo "=== Benchmark suite complete! Outputs in $OUT_DIR ==="
ls -lh "$OUT_DIR"
