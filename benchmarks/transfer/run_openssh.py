#!/usr/bin/env python3
"""Reference: the same transfers with OpenSSH `sftp -b` (OpenSSH sftp, NOT FileZilla).

Usage: run_openssh.py --env <sshd/env> --data <dir> --work <dir> --cases a,b --reps 3 --out x.jsonl
          [--port-override P] [--label openssh-sftp] [--dirs up,down] [-- extra sftp options]
Timing: secs includes the connection; secs_net = secs - (connection-only time measured in the same round).
Integrity: the server runs on the same machine; the target tree is compared with the source by SHA-256.
"""
import argparse, hashlib, tempfile, json, os, resource, shutil, subprocess, sys, time


def tree_hash(root):
    out = {}
    if os.path.isdir(root):
        for d, _, files in os.walk(root):
            for f in files:
                p = os.path.join(d, f)
                out[os.path.relpath(p, root)] = sha256(p)
    else:
        out[""] = sha256(root)
    return out


def sha256(p):
    h = hashlib.sha256()
    with open(p, "rb") as f:
        while chunk := f.read(1 << 20):
            h.update(chunk)
    return h.hexdigest()


def size_of(p):
    if os.path.isdir(p):
        return sum(os.path.getsize(os.path.join(d, f)) for d, _, fs in os.walk(p) for f in fs)
    return os.path.getsize(p)


def remove(p):
    if os.path.isdir(p):
        shutil.rmtree(p)
    elif os.path.exists(p):
        os.remove(p)


def quote(p):
    # In sftp batch commands only " and \ are escaped inside double quotes.
    return '"' + p.replace("\\", "\\\\").replace('"', '\\"') + '"'


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--env", required=True)
    ap.add_argument("--data", required=True)
    ap.add_argument("--work", required=True)
    ap.add_argument("--cases", required=True)
    ap.add_argument("--reps", type=int, default=3)
    ap.add_argument("--out", required=True)
    ap.add_argument("--label", default="openssh-sftp")
    ap.add_argument("--dirs", default="up,down")
    ap.add_argument("--port-override", type=int)
    ap.add_argument("extra", nargs="*")
    a = ap.parse_args()
    env = dict(l.strip().split("=", 1) for l in open(a.env) if "=" in l)
    host, port = env["XAXA_BENCH_SSH"].rsplit(":", 1)
    port = str(a.port_override or port)
    kh = os.path.join(os.path.dirname(a.env), "known_hosts")
    base = ["sftp", "-q", "-i", env["XAXA_BENCH_KEY"], "-P", port, "-o", "BatchMode=yes",
            "-o", "StrictHostKeyChecking=accept-new", "-o", f"UserKnownHostsFile={kh}",
            "-o", "HostKeyAlias=xaxa-bench", *a.extra]
    # A single SSH connection (ControlMaster) is reused: XAXA also uses an already open connection when measured.
    # The remaining fixed cost (channel + sftp-server start) is measured with a "pwd" round and subtracted in secs_net.
    os.makedirs(a.work, exist_ok=True)
    # Unix socket paths are limited to ~108 bytes: the work dir may be long, so a short temp dir is used.
    sock = os.path.join(tempfile.mkdtemp(prefix="xb-"), "cm")
    ssh = ["ssh", "-i", env["XAXA_BENCH_KEY"], "-p", port, "-o", "BatchMode=yes",
           "-o", "StrictHostKeyChecking=accept-new", "-o", f"UserKnownHostsFile={kh}",
           "-o", "HostKeyAlias=xaxa-bench", "-S", sock, f"{env['XAXA_BENCH_USER']}@{host}"]
    subprocess.run(ssh[:1] + ["-M", "-N", "-f"] + ssh[1:], check=True)
    base += ["-o", f"ControlPath={sock}", "-b", "-", f"{env['XAXA_BENCH_USER']}@{host}"]
    chk = subprocess.run(ssh[:1] + ["-O", "check"] + ssh[1:], capture_output=True, text=True).stderr
    master = int(chk.split("pid=")[1].split(")")[0])
    try:
        run(a, base, master)
    finally:
        subprocess.run(ssh[:1] + ["-O", "exit"] + ssh[1:], capture_output=True)


def proc_cpu(pid):
    # The master connection (ControlMaster) does the encryption; its CPU is not in the child rusage, so it is read from /proc.
    f = open(f"/proc/{pid}/stat").read().rsplit(")", 1)[1].split()
    return (int(f[11]) + int(f[12])) / os.sysconf("SC_CLK_TCK")


def run(a, base, master):
    with open(a.out, "a") as out:
        for case in a.cases.split(","):
            src = os.path.join(a.data, case)
            want, size = tree_hash(src), size_of(src)
            rec = "-r " if os.path.isdir(src) else ""
            for rep in range(a.reps):
                for d in a.dirs.split(","):
                    dst = os.path.join(a.work, f"{d}-{rep}-{case.replace('/', '_')}")
                    remove(dst)
                    verb = "put" if d == "up" else "get"
                    batch = f"{verb} {rec}{quote(src)} {quote(dst)}\n"
                    # Connection + authentication time is measured separately (the XAXA measurement excludes the connection).
                    t0 = time.perf_counter()
                    subprocess.run(base, input=b"pwd\n", capture_output=True, check=True)
                    connect = time.perf_counter() - t0
                    r0 = resource.getrusage(resource.RUSAGE_CHILDREN)
                    m0 = proc_cpu(master)
                    t0 = time.perf_counter()
                    p = subprocess.run(base, input=batch.encode(), capture_output=True)
                    secs = time.perf_counter() - t0
                    r1 = resource.getrusage(resource.RUSAGE_CHILDREN)
                    m1 = proc_cpu(master)
                    if p.returncode:
                        sys.exit(f"sftp error: {p.stderr.decode()}")
                    ok = tree_hash(dst) == want
                    remove(dst)
                    line = {"tool": a.label, "case": case, "dir": d, "rep": rep, "bytes": size,
                            "files": len(want), "secs": secs, "connect_secs": connect,
                            "secs_net": secs - connect, "mib_s_net": size / 1048576 / max(secs - connect, 1e-9),
                            "cpu_secs": (r1.ru_utime + r1.ru_stime) - (r0.ru_utime + r0.ru_stime) + m1 - m0,
                            "mib_s": size / 1048576 / secs, "sha256_ok": ok}
                    print(json.dumps(line), file=out, flush=True)
                    print(json.dumps(line), file=sys.stderr)
                    if not ok:
                        sys.exit(f"{case} {d}: SHA-256 mismatch")


if __name__ == "__main__":
    main()
