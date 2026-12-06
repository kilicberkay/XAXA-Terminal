#!/usr/bin/env python3
"""Başlangıç süresi ölçümü (Linux, Xvfb). Bağımlılık yok: python3 stdlib + xdotool + tauri-driver.

Kullanım:
  Xvfb :88 -screen 0 1600x1000x24 -nolisten tcp &
  DISPLAY=:88 python3 startup.py --bin <ikili> [<ikili2> ...] --mode window --runs 10 --out sonuç.json
  DISPLAY=:88 python3 startup.py --bin <ikili> --mode driver --runs 10 --out sonuç.json
Betik kendi D-Bus oturumunu açar ve sonunda o oturumun etkinleştirdiği servisleri (portal, a11y, ksecretd) kapatır:
single-instance eklentisi oturum veriyolunda ad alır; gerçek oturumda açık bir XAXA varsa ölçülen süreç ona devredip çıkar.

Modlar:
  window  ikili doğrudan başlatılır; süre = exec → pencere eşlendi (setup() içindeki show; xdotool ile 2 ms yoklama).
  driver  tauri-driver üzerinden; WebDriver oturumu açılış süresi + sayfa içi Navigation/Paint/Resource Timing ve
          kurulum ekranındaki #lock-new-pw öğesinin çizildiği an (vault_status IPC'si + ilk çizim).
Soğuk: her koşuda yeni HOME/XDG (WebKit önbelleği ve uygulama verisi yok) + ikilinin sayfa önbelleğinden
  posix_fadvise(DONTNEED) ile atılması (root gerekmez; paylaşılan WebKit/GTK kütüphaneleri başka süreçlerce
  eşlenmiş olabilir, onlar atılamaz). Sıcak: tek HOME, bir ısınma koşusundan sonra.
"""
import argparse, json, os, threading, shutil, signal, socket, statistics, subprocess, tempfile, time, urllib.error, urllib.request

LOCK_SEL = "#lock-new-pw"


def iso_env(home):
    env = dict(os.environ)
    for k, v in {"XDG_CONFIG_HOME": ".config", "XDG_DATA_HOME": ".local/share",
                 "XDG_CACHE_HOME": ".cache", "XDG_STATE_HOME": ".local/state"}.items():
        env[k] = os.path.join(home, v)
        os.makedirs(env[k], exist_ok=True)
    env["HOME"] = home
    env["SHELL"] = "/bin/sh"
    env.pop("WAYLAND_DISPLAY", None)
    env["GDK_BACKEND"] = "x11"
    return env


def evict(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
    finally:
        os.close(fd)


def visible_window(env):
    r = subprocess.run(["xdotool", "search", "--onlyvisible", "--name", "^XAXA Terminal$"],
                       env=env, capture_output=True, text=True)
    return r.returncode == 0 and r.stdout.strip() != ""


def kill_group(p):
    """Süreç grubunun tamamı (sürücü, WebKitWebDriver, uygulama) bitene kadar bekler: yarım kapanmış bir
    örnek varken yenisi başlarsa single-instance ona devredip çıkar ve ölçüm asılı kalır."""
    sig = signal.SIGTERM
    end = time.time() + 5
    while True:
        try:
            os.killpg(p.pid, sig)
        except ProcessLookupError:
            break
        p.poll()  # zombi kalmasın
        if time.time() > end:
            sig = signal.SIGKILL
        time.sleep(0.05)
    p.wait()


def run_window(binary, home, timeout=30):
    env = iso_env(home)
    t0 = time.perf_counter()
    p = subprocess.Popen([binary], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         start_new_session=True)
    try:
        while time.perf_counter() - t0 < timeout:
            if visible_window(env):
                return {"window_ms": (time.perf_counter() - t0) * 1000}
            if p.poll() is not None:
                raise RuntimeError(f"süreç erken çıktı ({p.returncode})")
            time.sleep(0.002)
        raise TimeoutError("pencere görünmedi")
    finally:
        kill_group(p)


def http(method, url, body=None, timeout=60):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(url, data=data, method=method, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"{method} {url}: {e.code} {e.read()[:500]!r}") from None


def wait_port(port, timeout=15):
    end = time.time() + timeout
    while time.time() < end:
        try:
            socket.create_connection(("127.0.0.1", port), 0.2).close()
            return
        except OSError:
            time.sleep(0.05)
    raise TimeoutError(f"port {port}")


# Öğe zaten varsa hemen döner (already=true): o durumda ready_ms bir üst sınırdır.
PAGE_JS = """
const done = arguments[arguments.length - 1];
const sel = arguments[0];
const already = !!document.querySelector(sel);
const finish = () => {
  const nav = performance.getEntriesByType('navigation')[0];
  done({
    already, ready_ms: performance.now(), timeOrigin: performance.timeOrigin,
    nav: nav ? {domInteractive: nav.domInteractive, dcl: nav.domContentLoadedEventEnd, load: nav.loadEventEnd,
                responseEnd: nav.responseEnd} : null,
    paint: performance.getEntriesByType('paint').map(e => [e.name, e.startTime]),
    res: performance.getEntriesByType('resource').map(e => [e.name, e.initiatorType, e.startTime, e.responseEnd, e.transferSize]),
  });
};
if (already) finish();
else { const tick = () => document.querySelector(sel) ? finish() : requestAnimationFrame(tick); tick(); }
"""


def run_driver(binary, home, port):
    env = iso_env(home)
    drv = subprocess.Popen(["tauri-driver", "--port", str(port), "--native-port", str(port + 1)], env=env,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    try:
        wait_port(port)
        wait_port(port + 1)  # tauri-driver yerel sürücüyü ayrıca başlatır; erken istek bağlantıyı düşürür
        base = f"http://127.0.0.1:{port}"
        caps = {"capabilities": {"alwaysMatch": {"browserName": "wry", "tauri:options": {"application": binary}}}}
        win = {}

        def watch_window():  # pencerenin eşlendiği an (duvar saati; timeOrigin ile aynı saat)
            while "t" not in win and time.time() * 1000 - t_wall < 30000:
                if visible_window(env):
                    win["t"] = time.time() * 1000
                time.sleep(0.002)

        t_wall = time.time() * 1000
        watcher = threading.Thread(target=watch_window, daemon=True)
        watcher.start()
        t0 = time.perf_counter()
        sid = http("POST", f"{base}/session", caps)["value"]["sessionId"]
        session_ms = (time.perf_counter() - t0) * 1000
        http("POST", f"{base}/session/{sid}/timeouts", {"script": 30000})
        page = http("POST", f"{base}/session/{sid}/execute/async", {"script": PAGE_JS, "args": [LOCK_SEL]})["value"]
        try:
            http("DELETE", f"{base}/session/{sid}", timeout=10)
        except Exception:
            pass
        watcher.join(1)
        origin = page["timeOrigin"] - t_wall
        fcp = dict(page["paint"]).get("first-contentful-paint")
        out = {"session_ms": session_ms, "origin_after_post_ms": origin, **page}
        if "t" in win:
            out["window_after_post_ms"] = win["t"] - t_wall
        if fcp is not None:
            out["fcp_after_post_ms"] = origin + fcp
            if "t" in win:  # pencere görünür ama içerik çizilmemiş süre (boş pencere)
                out["blank_window_ms"] = origin + fcp - out["window_after_post_ms"]
        if not page["already"]:
            out["ready_after_post_ms"] = origin + page["ready_ms"]
        if page["nav"]:
            out["dcl_ms"] = page["nav"]["dcl"]
        return out
    finally:
        kill_group(drv)


def summary(vals):
    vals = sorted(vals)
    return {"n": len(vals), "median": statistics.median(vals), "min": vals[0], "max": vals[-1],
            "stdev": statistics.stdev(vals) if len(vals) > 1 else 0.0}


def private_bus():
    """Özel oturum veriyolu; etkinleştirilen servisler ortamdaki işaretle bulunup sonda kapatılır."""
    mark = f"XAXA_STARTUP_BUS={os.getpid()}"
    os.environ["XAXA_STARTUP_BUS"] = str(os.getpid())
    out = subprocess.run(["dbus-daemon", "--session", "--fork", "--print-address=1", "--print-pid=1"],
                         capture_output=True, text=True, check=True).stdout.split()
    os.environ["DBUS_SESSION_BUS_ADDRESS"] = out[0]

    def cleanup():
        me = os.getpid()
        for pid in os.listdir("/proc"):
            if not pid.isdigit() or int(pid) == me:
                continue
            try:
                with open(f"/proc/{pid}/environ", "rb") as f:
                    if mark.encode() in f.read().split(b"\0"):
                        os.kill(int(pid), signal.SIGTERM)
            except (OSError, ProcessLookupError):
                pass
    return cleanup


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--bin", required=True, nargs="+", help="bir veya daha çok ikili (ABAB dönüşümlü koşulur)")
    ap.add_argument("--mode", choices=["window", "driver"], default="window")
    ap.add_argument("--runs", type=int, default=10)
    ap.add_argument("--port", type=int, default=4544)
    ap.add_argument("--out")
    a = ap.parse_args()
    bins = [os.path.abspath(b) for b in a.bin]
    root = tempfile.mkdtemp(prefix="xaxa-startup-")
    stop_bus = private_bus()
    warm_homes = {b: os.path.join(root, f"warm-{i}") for i, b in enumerate(bins)}
    raw = {b: {"cold": [], "warm": []} for b in bins}
    one = (lambda b, h: run_window(b, h)) if a.mode == "window" else (lambda b, h: run_driver(b, h, a.port))
    try:
        for b in bins:  # sıcak HOME'u ısıt (WebKit önbelleği, uygulama verisi oluşur)
            os.makedirs(warm_homes[b])
            one(b, warm_homes[b])
        for i in range(a.runs):
            for b in bins:
                cold_home = os.path.join(root, f"cold-{i}-{bins.index(b)}")
                os.makedirs(cold_home)
                evict(b)
                raw[b]["cold"].append(one(b, cold_home))
                shutil.rmtree(cold_home, ignore_errors=True)
                raw[b]["warm"].append(one(b, warm_homes[b]))
    finally:
        stop_bus()
        shutil.rmtree(root, ignore_errors=True)
    keys = ["window_ms"] if a.mode == "window" else [
        "window_after_post_ms", "origin_after_post_ms", "dcl_ms", "ready_ms", "fcp_after_post_ms",
        "ready_after_post_ms", "blank_window_ms", "session_ms"]
    out = {"mode": a.mode, "runs": a.runs, "summary": {}, "raw": raw}
    for b in bins:
        for kind in ("cold", "warm"):
            for k in keys:
                vals = [r[k] for r in raw[b][kind] if k in r]
                if vals:
                    s = summary(vals)
                    out["summary"][f"{os.path.basename(b)} {kind} {k}"] = s
                    print(f"{os.path.basename(b):28} {kind:4} {k:22} med {s['median']:8.1f}  min {s['min']:8.1f}"
                          f"  max {s['max']:8.1f}  sd {s['stdev']:6.1f}")
    if a.out:
        with open(a.out, "w") as f:
            json.dump(out, f, indent=1)


if __name__ == "__main__":
    main()
