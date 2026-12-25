#!/usr/bin/env python3
"""Render Swiss Modernist SVG benchmark charts (dark & light) directly from
verified raw v0.9.34 benchmark datasets in docs/benchmarks/v0.9.34/."""
import json
import os
import statistics
from html import escape

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
DATA_DIR = os.path.join(ROOT, "docs", "benchmarks", "v0.9.34")
OUT_DIR = os.path.join(ROOT, "docs", "benchmarks", "charts")
os.makedirs(OUT_DIR, exist_ok=True)

THEMES = {
    "dark": {
        "bg": "#0E0E12",
        "surface": "#17171D",
        "track": "#202027",
        "border": "#2A2A31",
        "grid": "#23232B",
        "text": "#F4F4F6",
        "text_sec": "#A3A3AB",
        "text_muted": "#8A8A93",
        "pink": "#F74A87",
        "pink_soft": "#C02863",
        "cyan": "#0DC4D5",
        "green": "#4FC798",
        "blue": "#8BB4FE",
        "amber": "#DDAB48",
        "slate": "#6B6B74",
    },
    "light": {
        "bg": "#F4F4F6",
        "surface": "#FFFFFF",
        "track": "#E9E9EC",
        "border": "#DCDCE0",
        "grid": "#E5E5EA",
        "text": "#0E0E12",
        "text_sec": "#4A4A52",
        "text_muted": "#6B6B74",
        "pink": "#C02863",
        "pink_soft": "#E03B77",
        "cyan": "#0E7490",
        "green": "#015A3F",
        "blue": "#1D4ED8",
        "amber": "#8A6200",
        "slate": "#8A8A93",
    },
}

FONT_SANS = "'Geist', 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
FONT_MONO = "'Geist Mono', 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace"


def svg_open(w, h, title, t):
    return [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}" role="img">',
        f'  <title>{escape(title)}</title>',
        f'  <defs><style>.sans{{font-family:{FONT_SANS};}}.mono{{font-family:{FONT_MONO};}}</style></defs>',
        f'  <rect x="0" y="0" width="{w}" height="{h}" rx="12" fill="{t["bg"]}" />',
        f'  <rect x="0.5" y="0.5" width="{w-1}" height="{h-1}" rx="12" fill="none" stroke="{t["border"]}" stroke-width="1" />',
    ]


def chart_header(out, w, title, subtitle, footer, t):
    out.append(f'  <rect x="28" y="24" width="6" height="20" rx="2" fill="{t["pink"]}" />')
    out.append(f'  <text x="44" y="39" class="sans" font-size="15.5" font-weight="700" letter-spacing="-0.02em" fill="{t["text"]}">{escape(title)}</text>')
    out.append(f'  <text x="{w-28}" y="38" text-anchor="end" class="mono" font-size="10.5" fill="{t["text_muted"]}">{escape(subtitle)}</text>')
    out.append(f'  <line x1="28" y1="56" x2="{w-28}" y2="56" stroke="{t["border"]}" stroke-width="1" />')
    return footer


def render_startup(env, sw, sd, mode):
    t = THEMES[mode]
    W, H = 960, 390
    out = svg_open(W, H, f"XAXA Terminal Startup Latency ({mode})", t)
    chart_header(
        out, W,
        "Startup Latency — Cold vs. Warm (Release Build)",
        f"v{env['version']} · {env['commit'][:8]} · Linux x86_64",
        None, t
    )

    sw_bin = next(iter(sw["raw"].keys()))
    sd_bin = next(iter(sd["raw"].keys()))

    def p95(vals):
        s = sorted(vals)
        return s[min(len(s) - 1, int(round(0.95 * (len(s) - 1))))]

    cold_win = [r["window_ms"] for r in sw["raw"][sw_bin]["cold"]]
    warm_win = [r["window_ms"] for r in sw["raw"][sw_bin]["warm"]]
    cold_fcp = [r["fcp_after_post_ms"] for r in sd["raw"][sd_bin]["cold"]]
    warm_fcp = [r["fcp_after_post_ms"] for r in sd["raw"][sd_bin]["warm"]]
    cold_rdy = [r["ready_after_post_ms"] for r in sd["raw"][sd_bin]["cold"]]
    warm_rdy = [r["ready_after_post_ms"] for r in sd["raw"][sd_bin]["warm"]]

    rows = [
        ("Warm window map (n=10)", statistics.median(warm_win), p95(warm_win), t["pink"]),
        ("Cold window map (n=10)", statistics.median(cold_win), p95(cold_win), t["pink_soft"]),
        ("Warm first contentful paint (n=5)", statistics.median(warm_fcp), p95(warm_fcp), t["cyan"]),
        ("Cold first contentful paint (n=5)", statistics.median(cold_fcp), p95(cold_fcp), t["blue"]),
        ("Warm interactive ready (n=5)", statistics.median(warm_rdy), p95(warm_rdy), t["green"]),
        ("Cold interactive ready (n=5)", statistics.median(cold_rdy), p95(cold_rdy), t["amber"]),
    ]

    max_ms = 400.0
    lx = 268
    rx = W - 160
    bw = rx - lx

    # Vertical grid
    for tick in (0, 100, 200, 300, 400):
        gx = lx + (tick / max_ms) * bw
        out.append(f'  <line x1="{gx:.1f}" y1="74" x2="{gx:.1f}" y2="332" stroke="{t["grid"]}" stroke-width="1" />')
        out.append(f'  <text x="{gx:.1f}" y="350" text-anchor="middle" class="mono" font-size="10" fill="{t["text_muted"]}">{tick} ms</text>')

    y = 92
    for label, med, p95_val, color in rows:
        bar_w = (med / max_ms) * bw
        p95_x = lx + (p95_val / max_ms) * bw
        out.append(f'  <text x="{lx-14}" y="{y+14}" text-anchor="end" class="sans" font-size="12" fill="{t["text"]}">{escape(label)}</text>')
        out.append(f'  <rect x="{lx}" y="{y}" width="{bw}" height="22" rx="4" fill="{t["track"]}" />')
        out.append(f'  <rect x="{lx}" y="{y}" width="{bar_w:.1f}" height="22" rx="4" fill="{color}" />')
        # P95 marker tick
        out.append(f'  <line x1="{p95_x:.1f}" y1="{y-3}" x2="{p95_x:.1f}" y2="{y+25}" stroke="{t["text"]}" stroke-width="1.5" opacity="0.65" />')
        out.append(f'  <text x="{rx+14}" y="{y+15}" class="mono" font-size="11.2" font-weight="600" fill="{t["text"]}">{med:.1f} ms</text>')
        out.append(f'  <text x="{W-28}" y="{y+15}" text-anchor="end" class="mono" font-size="10" fill="{t["text_muted"]}">p95 {p95_val:.0f}</text>')
        y += 40

    out.append(f'  <text x="28" y="{H-16}" class="mono" font-size="9.8" fill="{t["text_muted"]}">Lower is better · Bars = median, tick = P95 · {escape(env["cpu_model"])} ({env["ram_gib"]} GiB RAM) · Cold = fresh HOME + posix_fadvise(DONTNEED)</text>')
    out.append("</svg>\n")
    p = os.path.join(OUT_DIR, f"startup-latency-{mode}.svg")
    open(p, "w", encoding="utf-8").write("\n".join(out))
    print(f"Wrote {p}")


def render_transfers(env, sftp_rows, ftp_rows, mode):
    t = THEMES[mode]
    W, H = 960, 430
    out = svg_open(W, H, f"XAXA Terminal 100 MiB Transfer Throughput ({mode})", t)
    chart_header(
        out, W,
        "100 MiB Transfer Throughput — 20 ms Simulated WAN RTT",
        f"v{env['version']} · Release build · Median of 3 reps (MiB/s)",
        None, t
    )

    def sftp_med(case, direction, rtt):
        vals = [r["mib_s"] for r in sftp_rows if r["case"] == case and r["dir"] == direction and r["rtt_ms"] == rtt and r["ok"]]
        return statistics.median(vals) if vals else 0.0

    def ftp_med(proto, case, direction, rtt):
        vals = [
            r["mib_s"]
            for r in ftp_rows
            if r.get("protocol") == proto
            and r.get("case", "").endswith(f"-{case}")
            and r.get("dir") == direction
            and r.get("rtt_ms") == rtt
            and r.get("error") is None
        ]
        return statistics.median(vals) if vals else 0.0

    # Two side-by-side panels: Left = 20ms WAN RTT, Right = 0ms Loopback
    groups = [
        ("SFTP (SSH + SHA-256)", sftp_med("rand-100M", "down", 20), sftp_med("rand-100M", "up", 20),
         sftp_med("rand-100M", "down", 0), sftp_med("rand-100M", "up", 0)),
        ("FTP (Plain)", ftp_med("ftp", "100M", "down", 20), ftp_med("ftp", "100M", "up", 20),
         ftp_med("ftp", "100M", "down", 0), ftp_med("ftp", "100M", "up", 0)),
        ("FTPES (Explicit TLS)", ftp_med("ftpes", "100M", "down", 20), ftp_med("ftpes", "100M", "up", 20),
         ftp_med("ftpes", "100M", "down", 0), ftp_med("ftpes", "100M", "up", 0)),
        ("FTPS (Implicit TLS)", ftp_med("ftps", "100M", "down", 20), ftp_med("ftps", "100M", "up", 20),
         ftp_med("ftps", "100M", "down", 0), ftp_med("ftps", "100M", "up", 0)),
    ]

    # Legend
    out.append(f'  <rect x="28" y="68" width="10" height="10" rx="2" fill="{t["pink"]}" />')
    out.append(f'  <text x="44" y="77" class="sans" font-size="11.5" fill="{t["text_sec"]}">Download (MiB/s)</text>')
    out.append(f'  <rect x="166" y="68" width="10" height="10" rx="2" fill="{t["cyan"]}" />')
    out.append(f'  <text x="182" y="77" class="sans" font-size="11.5" fill="{t["text_sec"]}">Upload (MiB/s)</text>')

    # Panel A: 20 ms RTT (left half)
    out.append(f'  <rect x="28" y="92" width="446" height="296" rx="8" fill="{t["surface"]}" stroke="{t["border"]}" stroke-width="1" />')
    out.append(f'  <text x="44" y="114" class="mono" font-size="10.5" font-weight="600" fill="{t["pink"]}">20 ms RTT (SIMULATED WAN LINK)</text>')

    lx_a, rx_a = 176, 410
    bw_a = rx_a - lx_a
    max_a = 400.0
    for tick in (0, 100, 200, 300, 400):
        gx = lx_a + (tick / max_a) * bw_a
        out.append(f'  <line x1="{gx:.1f}" y1="126" x2="{gx:.1f}" y2="354" stroke="{t["grid"]}" stroke-width="1" />')
        out.append(f'  <text x="{gx:.1f}" y="372" text-anchor="middle" class="mono" font-size="9.5" fill="{t["text_muted"]}">{tick}</text>')

    y = 136
    for name, d20, u20, _, _ in groups:
        out.append(f'  <text x="{lx_a-10}" y="{y+22}" text-anchor="end" class="sans" font-size="11.5" font-weight="500" fill="{t["text"]}">{escape(name)}</text>')
        for idx, (val, col) in enumerate(((d20, t["pink"]), (u20, t["cyan"]))):
            by = y + idx * 20
            wbar = min(bw_a, (val / max_a) * bw_a)
            out.append(f'  <rect x="{lx_a}" y="{by}" width="{bw_a}" height="15" rx="3" fill="{t["track"]}" />')
            out.append(f'  <rect x="{lx_a}" y="{by}" width="{wbar:.1f}" height="15" rx="3" fill="{col}" />')
            out.append(f'  <text x="{rx_a+8}" y="{by+11.5}" class="mono" font-size="10.5" fill="{t["text"]}">{val:.1f}</text>')
        y += 56

    # Panel B: 0 ms Loopback (right half)
    out.append(f'  <rect x="490" y="92" width="442" height="296" rx="8" fill="{t["surface"]}" stroke="{t["border"]}" stroke-width="1" />')
    out.append(f'  <text x="506" y="114" class="mono" font-size="10.5" font-weight="600" fill="{t["pink"]}">0 ms RTT (LOOPBACK / ENGINE CEILING)</text>')

    lx_b, rx_b = 634, 864
    bw_b = rx_b - lx_b
    max_b = 3600.0
    for tick in (0, 1200, 2400, 3600):
        gx = lx_b + (tick / max_b) * bw_b
        out.append(f'  <line x1="{gx:.1f}" y1="126" x2="{gx:.1f}" y2="354" stroke="{t["grid"]}" stroke-width="1" />')
        out.append(f'  <text x="{gx:.1f}" y="372" text-anchor="middle" class="mono" font-size="9.5" fill="{t["text_muted"]}">{tick}</text>')

    y = 136
    for name, _, _, d0, u0 in groups:
        out.append(f'  <text x="{lx_b-10}" y="{y+22}" text-anchor="end" class="sans" font-size="11.5" font-weight="500" fill="{t["text"]}">{escape(name)}</text>')
        for idx, (val, col) in enumerate(((d0, t["pink"]), (u0, t["cyan"]))):
            by = y + idx * 20
            wbar = min(bw_b, (val / max_b) * bw_b)
            out.append(f'  <rect x="{lx_b}" y="{by}" width="{bw_b}" height="15" rx="3" fill="{t["track"]}" />')
            out.append(f'  <rect x="{lx_b}" y="{by}" width="{wbar:.1f}" height="15" rx="3" fill="{col}" />')
            out.append(f'  <text x="{rx_b+8}" y="{by+11.5}" class="mono" font-size="10.5" fill="{t["text"]}">{val:.0f}</text>')
        y += 56

    out.append(f'  <text x="28" y="{H-16}" class="mono" font-size="9.8" fill="{t["text_muted"]}">Higher is better · MiB/s · In-process release benchmarks (tmpfs /dev/shm); every SFTP transfer SHA-256 verified</text>')
    out.append("</svg>\n")
    p = os.path.join(OUT_DIR, f"transfer-throughput-{mode}.svg")
    open(p, "w", encoding="utf-8").write("\n".join(out))
    print(f"Wrote {p}")


def render_memory(env, res, soak, mode):
    t = THEMES[mode]
    W, H = 960, 410
    out = svg_open(W, H, f"XAXA Terminal Memory Footprint USS and PSS ({mode})", t)
    chart_header(
        out, W,
        "Memory Footprint — Unique Set Size (USS) & Proportional Set Size (PSS)",
        f"v{env['version']} · Linux /proc smaps_rollup · MiB",
        None, t
    )

    fresh = res["phases"]["fresh"]["total"]
    fresh_app = next(p for p in res["phases"]["fresh"]["procs"] if p["kind"] == "app")
    one = res["phases"]["oneTab"]["total"]
    vnc = soak["scenarios"]["vnc"]
    rdp = soak["scenarios"]["rdp"]

    def mib(kb): return kb / 1024.0
    def peak_uss(sc):
        peaks = [r["peak"]["total"]["ussKb"] for r in sc.get("rounds", []) if "peak" in r and "total" in r["peak"]]
        return mib(max(peaks)) if peaks else 0.0

    vnc_peak_uss = peak_uss(vnc)
    rdp_peak_uss = peak_uss(rdp)
    vnc_closed = vnc["comparisons"]["lastClosed"]["total"]
    rdp_closed = rdp["comparisons"]["lastClosed"]["total"]

    rows = [
        ("Rust backend only (idle, 0 tabs)", mib(fresh_app["ussKb"]), mib(fresh_app["pssKb"]), t["pink"]),
        ("Full tree: Idle (0 tabs, vault unlocked)", mib(fresh["ussKb"]), mib(fresh["pssKb"]), t["cyan"]),
        ("Full tree: 1 active local terminal", mib(one["ussKb"]), mib(one["pssKb"]), t["blue"]),
        ("Soak: VNC session peak (RFB 3.8)", vnc_peak_uss, None, t["green"]),
        ("Soak: VNC after close (settled)", mib(vnc_closed["ussKb"]), mib(vnc_closed["pssKb"]), t["green"]),
        ("Soak: RDP session peak (FreeRDP 3)", rdp_peak_uss, None, t["amber"]),
        ("Soak: RDP after close (malloc_trim)", mib(rdp_closed["ussKb"]), mib(rdp_closed["pssKb"]), t["pink"]),
    ]

    max_mb = 560.0
    lx = 290
    rx = W - 155
    bw = rx - lx

    for tick in (0, 140, 280, 420, 560):
        gx = lx + (tick / max_mb) * bw
        out.append(f'  <line x1="{gx:.1f}" y1="74" x2="{gx:.1f}" y2="352" stroke="{t["grid"]}" stroke-width="1" />')
        out.append(f'  <text x="{gx:.1f}" y="370" text-anchor="middle" class="mono" font-size="10" fill="{t["text_muted"]}">{tick} MiB</text>')

    y = 88
    for label, uss, pss, col in rows:
        w_uss = (uss / max_mb) * bw
        out.append(f'  <text x="{lx-14}" y="{y+14}" text-anchor="end" class="sans" font-size="11.8" fill="{t["text"]}">{escape(label)}</text>')
        out.append(f'  <rect x="{lx}" y="{y}" width="{bw}" height="21" rx="4" fill="{t["track"]}" />')
        if pss is not None:
            w_pss = (pss / max_mb) * bw
            out.append(f'  <rect x="{lx}" y="{y}" width="{w_pss:.1f}" height="21" rx="4" fill="{col}" opacity="0.32" />')
        out.append(f'  <rect x="{lx}" y="{y}" width="{w_uss:.1f}" height="21" rx="4" fill="{col}" />')
        if pss is not None:
            out.append(f'  <text x="{rx+10}" y="{y+14.5}" class="mono" font-size="11" font-weight="600" fill="{t["text"]}">{uss:.1f} USS</text>')
            out.append(f'  <text x="{rx+76}" y="{y+14.5}" class="mono" font-size="10" fill="{t["text_muted"]}">({pss:.0f} PSS)</text>')
        else:
            out.append(f'  <text x="{rx+10}" y="{y+14.5}" class="mono" font-size="11" font-weight="600" fill="{t["text"]}">{uss:.1f} USS</text>')
        y += 37

    rdp_trim = rdp_peak_uss - mib(rdp_closed["ussKb"])
    out.append(f'  <text x="28" y="{H-16}" class="mono" font-size="9.8" fill="{t["text_muted"]}">Solid = USS (private memory); faded extension = PSS (incl. shared libs) · RDP releases ~{rdp_trim:.0f} MiB on close via malloc_trim(0)</text>')
    out.append("</svg>\n")
    p = os.path.join(OUT_DIR, f"memory-profile-{mode}.svg")
    open(p, "w", encoding="utf-8").write("\n".join(out))
    print(f"Wrote {p}")


def render_packages(env, mode):
    t = THEMES[mode]
    W, H = 960, 380
    out = svg_open(W, H, f"XAXA Terminal Release Package Sizes ({mode})", t)
    chart_header(
        out, W,
        "Published Release Artifact Sizes — v0.9.41",
        "v0.9.41 GitHub Release · Exact byte sizes (MiB)",
        None, t
    )

    # Exact byte sizes verified from the published v0.9.41 release assets
    pkgs = [
        ("Windows NSIS Installer (.exe)", 7526748 / (1024 * 1024), t["pink"], "Includes ConPTY"),
        ("macOS Apple Silicon (.dmg)", 9937664 / (1024 * 1024), t["cyan"], "aarch64"),
        ("Windows Portable (.zip)", 9899916 / (1024 * 1024), t["pink_soft"], "Zero-install"),
        ("macOS Intel (.dmg)", 10650854 / (1024 * 1024), t["blue"], "x86_64"),
        ("Linux Debian / Ubuntu (.deb)", 11315774 / (1024 * 1024), t["green"], "FreeRDP 3 bridge"),
        ("Linux Fedora / SUSE (.rpm)", 11322717 / (1024 * 1024), t["green"], "FreeRDP 3 bridge"),
        ("Linux Universal (.AppImage)", 88861176 / (1024 * 1024), t["slate"], "Bundles WebKitGTK"),
    ]

    max_mb = 90.0
    lx = 235
    rx = W - 215
    bw = rx - lx

    for tick in (0, 15, 30, 45, 60, 75, 90):
        gx = lx + (tick / max_mb) * bw
        out.append(f'  <line x1="{gx:.1f}" y1="74" x2="{gx:.1f}" y2="322" stroke="{t["grid"]}" stroke-width="1" />')
        out.append(f'  <text x="{gx:.1f}" y="340" text-anchor="middle" class="mono" font-size="10" fill="{t["text_muted"]}">{tick} MiB</text>')

    y = 86
    for label, mb, col, note in pkgs:
        wbar = max(4.0, (mb / max_mb) * bw)
        out.append(f'  <text x="{lx-14}" y="{y+14}" text-anchor="end" class="sans" font-size="12" fill="{t["text"]}">{escape(label)}</text>')
        out.append(f'  <rect x="{lx}" y="{y}" width="{bw}" height="20" rx="4" fill="{t["track"]}" />')
        out.append(f'  <rect x="{lx}" y="{y}" width="{wbar:.1f}" height="20" rx="4" fill="{col}" />')
        out.append(f'  <text x="{rx+10}" y="{y+14}" class="mono" font-size="11.2" font-weight="600" fill="{t["text"]}">{mb:.2f} MiB</text>')
        out.append(f'  <text x="{rx+80}" y="{y+14}" class="sans" font-size="10" fill="{t["text_muted"]}">{escape(note)}</text>')
        y += 33

    out.append(f'  <text x="28" y="{H-16}" class="mono" font-size="9.8" fill="{t["text_muted"]}">System WebView architecture keeps native installers under 11 MiB · AppImage bundles GTK/WebKit runtime libraries</text>')
    out.append("</svg>\n")
    p = os.path.join(OUT_DIR, f"package-sizes-{mode}.svg")
    open(p, "w", encoding="utf-8").write("\n".join(out))
    print(f"Wrote {p}")


def main():
    env = json.load(open(os.path.join(DATA_DIR, "environment.json")))
    sw = json.load(open(os.path.join(DATA_DIR, "startup-window.json")))
    sd = json.load(open(os.path.join(DATA_DIR, "startup-driver.json")))
    res = json.load(open(os.path.join(DATA_DIR, "resources.json")))
    soak = json.load(open(os.path.join(DATA_DIR, "soak.json")))
    sftp_rows = [json.loads(l) for l in open(os.path.join(DATA_DIR, "sftp-transfer.jsonl")) if l.strip()]
    ftp_rows = [json.loads(l) for l in open(os.path.join(DATA_DIR, "ftp-transfer.jsonl")) if l.strip()]

    for m in ("dark", "light"):
        render_startup(env, sw, sd, m)
        render_transfers(env, sftp_rows, ftp_rows, m)
        render_memory(env, res, soak, m)
        render_packages(env, m)


if __name__ == "__main__":
    main()
