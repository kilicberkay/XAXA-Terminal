#!/usr/bin/env python3
"""Generate Swiss Modernist system and security architecture SVG diagrams (dark & light)
for XAXA Terminal v0.9.34 using verified brand tokens."""
import os
from html import escape

OUT_DIR = os.path.join(os.path.dirname(__file__), "..", "..", "docs", "diagrams")
os.makedirs(OUT_DIR, exist_ok=True)

THEMES = {
    "dark": {
        "bg": "#0E0E12",
        "surface": "#17171D",
        "raised": "#202027",
        "border": "#2A2A31",
        "border_strong": "#3A3A44",
        "text": "#F4F4F6",
        "text_sec": "#A3A3AB",
        "text_muted": "#8A8A93",
        "pink": "#F74A87",
        "pink_bg": "#24121A",
        "pink_border": "#6B1D3B",
        "green": "#4FC798",
        "cyan": "#0DC4D5",
        "blue": "#8BB4FE",
        "amber": "#DDAB48",
        "pill_bg": "#1B1B22",
    },
    "light": {
        "bg": "#F4F4F6",
        "surface": "#FFFFFF",
        "raised": "#F4F4F6",
        "border": "#DCDCE0",
        "border_strong": "#C2C2C8",
        "text": "#0E0E12",
        "text_sec": "#4A4A52",
        "text_muted": "#6B6B74",
        "pink": "#C02863",
        "pink_bg": "#FFEBF3",
        "pink_border": "#FF9BBD",
        "green": "#015A3F",
        "cyan": "#0E7490",
        "blue": "#1D4ED8",
        "amber": "#8A6200",
        "pill_bg": "#E9E9EC",
    },
}

FONT_SANS = "'Geist', 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
FONT_MONO = "'Geist Mono', 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace"


def svg_header(w, h, title, t):
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}" role="img">
  <title>{escape(title)}</title>
  <defs>
    <style>
      .sans {{ font-family: {FONT_SANS}; }}
      .mono {{ font-family: {FONT_MONO}; }}
    </style>
    <marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 1 1 L 9 5 L 1 9 z" fill="{t['pink']}" />
    </marker>
    <marker id="arrow-muted" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 1 1 L 9 5 L 1 9 z" fill="{t['border_strong']}" />
    </marker>
  </defs>
  <rect x="0" y="0" width="{w}" height="{h}" rx="12" fill="{t['bg']}" />
  <rect x="0.5" y="0.5" width="{w-1}" height="{h-1}" rx="12" fill="none" stroke="{t['border']}" stroke-width="1" />
'''


def card(x, y, w, h, title, subtitle, items, accent, t):
    parts = [
        f'  <rect x="{x}" y="{y}" width="{w}" height="{h}" rx="6" fill="{t["raised"]}" stroke="{t["border"]}" stroke-width="1" />',
        f'  <rect x="{x}" y="{y}" width="{w}" height="2.5" rx="1" fill="{accent}" />',
        f'  <text x="{x+14}" y="{y+24}" class="sans" font-size="13" font-weight="600" fill="{t["text"]}">{escape(title)}</text>',
        f'  <text x="{x+14}" y="{y+40}" class="mono" font-size="10.5" fill="{t["text_muted"]}">{escape(subtitle)}</text>',
    ]
    cy = y + 60
    for line in items:
        parts.append(
            f'  <circle cx="{x+18}" cy="{cy-3.5}" r="2" fill="{accent}" />'
            f'  <text x="{x+27}" y="{cy}" class="sans" font-size="11.5" fill="{t["text_sec"]}">{escape(line)}</text>'
        )
        cy += 17.5
    return "\n".join(parts)


def render_system(mode):
    t = THEMES[mode]
    W, H = 1120, 680
    out = [svg_header(W, H, f"XAXA Terminal System Architecture ({mode})", t)]

    # Top title bar
    out.append(f'  <rect x="28" y="24" width="6" height="22" rx="2" fill="{t["pink"]}" />')
    out.append(f'  <text x="44" y="40" class="sans" font-size="16" font-weight="700" letter-spacing="-0.02em" fill="{t["text"]}">XAXA Terminal — System Architecture</text>')
    out.append(f'  <text x="{W-28}" y="39" text-anchor="end" class="mono" font-size="11" fill="{t["text_muted"]}">v0.9.34 · Tauri 2 (Rust) + Svelte 5 · Local-only</text>')
    out.append(f'  <line x1="28" y1="60" x2="{W-28}" y2="60" stroke="{t["border"]}" stroke-width="1" />')

    # LAYER 1: Frontend / WebView
    out.append(f'  <rect x="28" y="76" width="{W-56}" height="180" rx="8" fill="{t["surface"]}" stroke="{t["border"]}" stroke-width="1" />')
    out.append(f'  <text x="44" y="98" class="mono" font-size="10.5" font-weight="600" letter-spacing="0.06em" fill="{t["pink"]}">01 · PRESENTATION LAYER — SYSTEM WEBVIEW (SVELTE 5 + TYPESCRIPT)</text>')
    out.append(f'  <text x="{W-44}" y="98" text-anchor="end" class="mono" font-size="10" fill="{t["text_muted"]}">64 components · 10 locales + RTL · bundled Geist fonts</text>')

    cw = 248
    gap = 16
    x0 = 44
    y1 = 110
    h1 = 132
    out.append(card(x0, y1, cw, h1, "Workspace & Shell UI", "App.svelte · ProjectsView", [
        "Sidebar: Connections & Projects",
        "TabBar, 9 split layouts (to 3x3)",
        "Agent Cockpit (OSC 7501/133)",
        "Command Palette & 10 Settings tabs",
    ], t["pink"], t))
    out.append(card(x0 + (cw + gap), y1, cw, h1, "Terminal Renderer", "@xterm/xterm 6 + 7 addons", [
        "WebGL renderer (9-ctx LRU) & DOM",
        "Search, Links, Sixel/iTerm2 images",
        "Multi-exec + production guardrails",
        "Keyword highlight Web Worker",
    ], t["cyan"], t))
    out.append(card(x0 + 2 * (cw + gap), y1, cw, h1, "Files, Diff & Git UI", "FileManager · GitChangesDialog", [
        "Dual-pane & SSH SFTP side panel",
        "Syntax editor, Diff & file history",
        "Resumable transfer queue & sync",
        "Git diff, staging, worktrees",
    ], t["green"], t))
    out.append(card(x0 + 3 * (cw + gap), y1, cw, h1, "Multi-Window & Desktop", "tab-N · DesktopTab · rdp-mon-*", [
        "Detached live terminal/RDP tabs",
        "WebGL YUV420/444 canvas & audio",
        "Multi-monitor RDP companions",
        "Desktop Wall & annotator/redact",
    ], t["blue"], t))

    # IPC BRIDGE BAR
    y_ipc = 274
    out.append(f'  <line x1="280" y1="256" x2="280" y2="{y_ipc}" stroke="{t["pink"]}" stroke-width="1.5" marker-start="url(#arrow)" marker-end="url(#arrow)" />')
    out.append(f'  <line x1="840" y1="256" x2="840" y2="{y_ipc}" stroke="{t["pink"]}" stroke-width="1.5" marker-start="url(#arrow)" marker-end="url(#arrow)" />')

    out.append(f'  <rect x="28" y="{y_ipc}" width="{W-56}" height="52" rx="8" fill="{t["pink_bg"]}" stroke="{t["pink_border"]}" stroke-width="1" />')
    out.append(f'  <text x="44" y="{y_ipc+21}" class="mono" font-size="11" font-weight="600" fill="{t["pink"]}">IPC BOUNDARY · TAURI 2 + LOOPBACK WS</text>')
    out.append(f'  <text x="44" y="{y_ipc+39}" class="sans" font-size="11.5" fill="{t["text_sec"]}">278 #[tauri::command] handlers wrapped in guard_locked (42-cmd allowlist)  ·  Secrets never sent to WebView  ·  ws://127.0.0.1:&lt;port&gt;/?token=&lt;uuid&gt; for VNC/RDP frames</text>')

    y2_box = 344
    out.append(f'  <line x1="280" y1="{y_ipc+52}" x2="280" y2="{y2_box}" stroke="{t["pink"]}" stroke-width="1.5" marker-start="url(#arrow)" marker-end="url(#arrow)" />')
    out.append(f'  <line x1="840" y1="{y_ipc+52}" x2="840" y2="{y2_box}" stroke="{t["pink"]}" stroke-width="1.5" marker-start="url(#arrow)" marker-end="url(#arrow)" />')

    # LAYER 2: Rust Async Core
    out.append(f'  <rect x="28" y="{y2_box}" width="{W-56}" height="180" rx="8" fill="{t["surface"]}" stroke="{t["border"]}" stroke-width="1" />')
    out.append(f'  <text x="44" y="{y2_box+22}" class="mono" font-size="10.5" font-weight="600" letter-spacing="0.06em" fill="{t["pink"]}">02 · RUST ASYNC CORE — TOKIO RUNTIME (44 MODULES · RUST EDITION 2024)</text>')
    out.append(f'  <text x="{W-44}" y="{y2_box+22}" text-anchor="end" class="mono" font-size="10" fill="{t["text_muted"]}">No backend server · No cloud · Zero telemetry</text>')

    y2 = y2_box + 34
    out.append(card(x0, y2, cw, h1, "SSH & Tunnels", "russh 0.66 · ring · known_hosts", [
        "ML-KEM768+X25519 PQ KEX, FIDO2",
        "ProxyJump chains, ProxyCommand",
        "-L / -R / -D (SOCKS5) & X11 fwd",
        "Linux /proc stats, Docker, systemd",
    ], t["pink"], t))
    out.append(card(x0 + (cw + gap), y2, cw, h1, "File Protocol Engines", "russh-sftp · suppaftp · reqwest", [
        "Pooled SFTP + automatic SCP fallback",
        "FTP / FTPS / FTPES (rustls pinning)",
        "S3 SigV4 & WebDAV/S (ETag/quota)",
        "External editor watch & SHA-256",
    ], t["green"], t))
    out.append(card(x0 + 2 * (cw + gap), y2, cw, h1, "Remote Desktop Engines", "ironrdp 0.13 · libfreerdp3 · RFB", [
        "Pure-Rust RFB 3.8 VNC + VeNCrypt",
        "IronRDP (all OS) + NLA/TLS only",
        "Runtime FreeRDP 3 C bridge (Linux packages)",
        "SSH jump tunnel, GFX H.264, audio",
    ], t["blue"], t))
    out.append(card(x0 + 3 * (cw + gap), y2, cw, h1, "Local PTY, Serial & Git", "portable-pty · serial2 · git.rs", [
        "Unix PTY / Windows ConPTY + WSL",
        "Serial UART/COM & RFC 854 Telnet",
        "ZMODEM CRC-16 & session logging",
        "Hardened git watcher & local stats",
    ], t["amber"], t))

    # LAYER 3: Persistence & OS
    y3 = 544
    out.append(f'  <line x1="200" y1="{y2_box+180}" x2="200" y2="{y3}" stroke="{t["border_strong"]}" stroke-width="1.2" marker-end="url(#arrow-muted)" />')
    out.append(f'  <line x1="560" y1="{y2_box+180}" x2="560" y2="{y3}" stroke="{t["border_strong"]}" stroke-width="1.2" marker-end="url(#arrow-muted)" />')
    out.append(f'  <line x1="920" y1="{y2_box+180}" x2="920" y2="{y3}" stroke="{t["border_strong"]}" stroke-width="1.2" marker-end="url(#arrow-muted)" />')

    out.append(f'  <rect x="28" y="{y3}" width="{W-56}" height="112" rx="8" fill="{t["surface"]}" stroke="{t["border"]}" stroke-width="1" />')
    out.append(f'  <text x="44" y="{y3+22}" class="mono" font-size="10.5" font-weight="600" letter-spacing="0.06em" fill="{t["pink"]}">03 · LOCAL ENCRYPTED STORAGE &amp; OS INTEGRATION</text>')

    bw = 334
    bx0 = 44
    by = y3 + 34
    bh = 64
    boxes = [
        ("Encrypted Vault (vault.xaxa)", "Argon2id + XChaCha20-Poly1305 · 0600 atomic write", "Profiles, secrets, known_hosts, certs · BYO-Sync merge", t["pink"]),
        ("Device-Local Encrypted Data", "OS config dir only · never exported or synced", "history · clipboard · scrollback.xaxa · versions/", t["amber"]),
        ("OS Services & Distribution", "Keyring 3.6 · System Tray · Minisign Updater", "ssh-agent · Drag-out · ConPTY (Win) · FreeRDP 3", t["cyan"]),
    ]
    for i, (bt, bs, bd, ac) in enumerate(boxes):
        bx = bx0 + i * (bw + 15)
        out.append(f'  <rect x="{bx}" y="{by}" width="{bw}" height="{bh}" rx="6" fill="{t["raised"]}" stroke="{t["border"]}" stroke-width="1" />')
        out.append(f'  <rect x="{bx}" y="{by}" width="3" height="{bh}" rx="1.5" fill="{ac}" />')
        out.append(f'  <text x="{bx+13}" y="{by+19}" class="sans" font-size="12" font-weight="600" fill="{t["text"]}">{escape(bt)}</text>')
        out.append(f'  <text x="{bx+13}" y="{by+35}" class="mono" font-size="9.5" fill="{t["text_muted"]}">{escape(bs)}</text>')
        out.append(f'  <text x="{bx+13}" y="{by+51}" class="sans" font-size="10.2" fill="{t["text_sec"]}">{escape(bd)}</text>')

    out.append("</svg>\n")
    path = os.path.join(OUT_DIR, f"system-architecture-{mode}.svg")
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(out))
    print(f"Wrote {path}")


def render_security(mode):
    t = THEMES[mode]
    W, H = 1120, 560
    out = [svg_header(W, H, f"XAXA Terminal Security & Vault Architecture ({mode})", t)]

    # Top title bar
    out.append(f'  <rect x="28" y="24" width="6" height="22" rx="2" fill="{t["pink"]}" />')
    out.append(f'  <text x="44" y="40" class="sans" font-size="16" font-weight="700" letter-spacing="-0.02em" fill="{t["text"]}">XAXA Terminal — Local-First Security &amp; Vault Flow</text>')
    out.append(f'  <text x="{W-28}" y="39" text-anchor="end" class="mono" font-size="11" fill="{t["text_muted"]}">Argon2id + XChaCha20-Poly1305 · Zeroize · Verified in src-tauri/src/vault.rs</text>')
    out.append(f'  <line x1="28" y1="60" x2="{W-28}" y2="60" stroke="{t["border"]}" stroke-width="1" />')

    # Row 1: Key Derivation Pipeline (4 sequential stages)
    out.append(f'  <text x="28" y="84" class="mono" font-size="10.5" font-weight="600" letter-spacing="0.06em" fill="{t["pink"]}">01 · KEY DERIVATION &amp; MEMORY HYGIENE</text>')
    y1 = 96
    h1 = 118
    stages = [
        (28, 240, "Unlock Input", "Master Password / Keyring", [
            "Min 10 chars, backoff 250ms–5s",
            "Password never written to disk",
            "Optional OS keyring (off default)",
        ], t["pink"]),
        (296, 245, "Argon2id v0x13 KDF", "argon2 0.6 · 16B random salt", [
            "m = 64 MiB · t = 3 · p = 1",
            "Load bounds: m <= 1 GiB",
            "Import bounds: m <= 256 MiB",
        ], t["cyan"]),
        (569, 245, "Zeroizing Vault Key", "zeroize 1.9 · 32-byte key in RAM", [
            "Zeroized immediately on lock",
            "Exact-size serialization counter",
            "secrets.rs blocks UI secret read",
        ], t["green"]),
        (842, 250, "AEAD File Format", "XChaCha20-Poly1305 · 61B AAD", [
            "Fresh 24-byte nonce every write",
            "0700 dir / 0600 file + fsync",
            "Atomic rename + verified .bak",
        ], t["amber"]),
    ]
    for idx, (x, w, title, sub, items, ac) in enumerate(stages):
        out.append(card(x, y1, w, h1, title, sub, items, ac, t))
        if idx < len(stages) - 1:
            nx = stages[idx + 1][0]
            out.append(f'  <line x1="{x+w+2}" y1="{y1+h1/2}" x2="{nx-4}" y2="{y1+h1/2}" stroke="{t["pink"]}" stroke-width="1.5" marker-end="url(#arrow)" />')

    # Row 2: Two side-by-side panels (IPC & Lock Gate | Storage Isolation)
    y2 = 238
    h2 = 148
    # Left panel: IPC Lock Gate
    out.append(f'  <rect x="28" y="{y2}" width="516" height="{h2}" rx="8" fill="{t["surface"]}" stroke="{t["border"]}" stroke-width="1" />')
    out.append(f'  <text x="44" y="{y2+22}" class="mono" font-size="10.5" font-weight="600" letter-spacing="0.06em" fill="{t["pink"]}">02 · IPC ENFORCEMENT &amp; AUTO-LOCK (lib.rs)</text>')
    items_ipc = [
        ("guard_locked:", "Wraps all 278 Tauri cmds; returns err.vault.locked when locked"),
        ("42-cmd allowlist:", "Only unlock/create/status/reset, tray, and teardown allowed"),
        ("Auto-lock & sleep:", "15 min default idle + instant lock on >3 min OS sleep gap"),
        ("WebView boundary:", "Strict CSP, per-window caps, loopback 127.0.0.1 WS token"),
    ]
    cy = y2 + 48
    for k, v in items_ipc:
        out.append(f'  <circle cx="48" cy="{cy-3.5}" r="2.2" fill="{t["pink"]}" />')
        out.append(f'  <text x="58" y="{cy}" class="sans" font-size="11.2" fill="{t["text_sec"]}"><tspan font-weight="600" fill="{t["text"]}">{escape(k)}</tspan> {escape(v)}</text>')
        cy += 23

    # Right panel: Storage Partitioning
    out.append(f'  <rect x="564" y="{y2}" width="528" height="{h2}" rx="8" fill="{t["surface"]}" stroke="{t["border"]}" stroke-width="1" />')
    out.append(f'  <text x="580" y="{y2+22}" class="mono" font-size="10.5" font-weight="600" letter-spacing="0.06em" fill="{t["pink"]}">03 · ENCRYPTED STORAGE PARTITIONING</text>')

    out.append(f'  <rect x="580" y="{y2+36}" width="242" height="96" rx="6" fill="{t["raised"]}" stroke="{t["border"]}" stroke-width="1" />')
    out.append(f'  <rect x="580" y="{y2+36}" width="242" height="2.5" fill="{t["green"]}" />')
    out.append(f'  <text x="592" y="{y2+56}" class="mono" font-size="11" font-weight="600" fill="{t["text"]}">vault.xaxa (BYO-Sync safe)</text>')
    out.append(f'  <text x="592" y="{y2+74}" class="sans" font-size="11" fill="{t["text_sec"]}">Profiles, Identities, Snippets,</text>')
    out.append(f'  <text x="592" y="{y2+90}" class="sans" font-size="11" fill="{t["text_sec"]}">Group Defaults, known_hosts, Certs</text>')
    out.append(f'  <text x="592" y="{y2+110}" class="mono" font-size="9.8" fill="{t["text_muted"]}">5s poll · LWW + 90d tombstones</text>')

    out.append(f'  <rect x="834" y="{y2+36}" width="242" height="96" rx="6" fill="{t["raised"]}" stroke="{t["border"]}" stroke-width="1" />')
    out.append(f'  <rect x="834" y="{y2+36}" width="242" height="2.5" fill="{t["amber"]}" />')
    out.append(f'  <text x="846" y="{y2+56}" class="mono" font-size="11" font-weight="600" fill="{t["text"]}">Device-Local Only (never synced)</text>')
    out.append(f'  <text x="846" y="{y2+74}" class="sans" font-size="11" fill="{t["text_sec"]}">history.xaxa · clipboard.xaxa</text>')
    out.append(f'  <text x="846" y="{y2+90}" class="sans" font-size="11" fill="{t["text_sec"]}">scrollback.xaxa · versions/ (50 MiB)</text>')
    out.append(f'  <text x="846" y="{y2+110}" class="mono" font-size="9.8" fill="{t["text_muted"]}">Excluded from exports &amp; sync</text>')

    # Row 3: Untrusted Boundary Defenses
    y3 = 406
    h3 = 128
    out.append(f'  <rect x="28" y="{y3}" width="{W-56}" height="{h3}" rx="8" fill="{t["surface"]}" stroke="{t["border"]}" stroke-width="1" />')
    out.append(f'  <text x="44" y="{y3+22}" class="mono" font-size="10.5" font-weight="600" letter-spacing="0.06em" fill="{t["pink"]}">04 · PROTOCOL TRUST &amp; UNTRUSTED INPUT HARDENING</text>')

    defenses = [
        ("SSH & TLS Pinning", "known_hosts glob/! + SHA-256 DER",
         "Checks vault + ~/.ssh/known_hosts (@revoked &",
         "@cert-authority). Pins FTPS/VNC/RDP; no plain RDP.", t["blue"]),
        ("Untrusted Vault & Settings Import", "sanitize_untrusted + guardImport",
         "Strips startup cmds, expect rules, tunnels,",
         "ProxyCommand; rejects known_hosts wildcards.", t["pink"]),
        ("Hostile Git & OS Protections", "git.rs + UNC/file:// block",
         "Disables repo hooks, packObjectsHook, fetch.all,",
         "GIT_ALLOW_PROTOCOL=none; blocks UNC/host file://.", t["green"]),
    ]
    dw = 334
    for i, (dt, ds, l1, l2, ac) in enumerate(defenses):
        dx = 44 + i * (dw + 15)
        dy = y3 + 34
        out.append(f'  <rect x="{dx}" y="{dy}" width="{dw}" height="80" rx="6" fill="{t["raised"]}" stroke="{t["border"]}" stroke-width="1" />')
        out.append(f'  <rect x="{dx}" y="{dy}" width="3" height="80" rx="1.5" fill="{ac}" />')
        out.append(f'  <text x="{dx+13}" y="{dy+19}" class="sans" font-size="12" font-weight="600" fill="{t["text"]}">{escape(dt)}</text>')
        out.append(f'  <text x="{dx+13}" y="{dy+34}" class="mono" font-size="9.8" fill="{t["text_muted"]}">{escape(ds)}</text>')
        out.append(f'  <text x="{dx+13}" y="{dy+52}" class="sans" font-size="10.4" fill="{t["text_sec"]}">{escape(l1)}</text>')
        out.append(f'  <text x="{dx+13}" y="{dy+67}" class="sans" font-size="10.4" fill="{t["text_sec"]}">{escape(l2)}</text>')

    out.append("</svg>\n")
    path = os.path.join(OUT_DIR, f"security-architecture-{mode}.svg")
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(out))
    print(f"Wrote {path}")


if __name__ == "__main__":
    for m in ("dark", "light"):
        render_system(m)
        render_security(m)
