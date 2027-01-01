import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import type { DownloadEvent, Update } from "@tauri-apps/plugin-updater";
import { deferred, ipc, settle, stubMatchMedia } from "./test-utils";

const h = vi.hoisted(() => ({ check: vi.fn(), relaunch: vi.fn() }));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: h.check }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: h.relaunch }));

type Mod = typeof import("./updates.svelte");
let m: Mod;
let settings: typeof import("./settings.svelte").settings;
let toasts: typeof import("./toast.svelte").toasts;
let io: ReturnType<typeof ipc>;

const MANAGED_TEXT = "This installation is updated by the package manager (e.g. apt upgrade, dnf upgrade, pacman -Syu).";
const DAY = 24 * 60 * 60 * 1000;

async function load(managed: "package" | "external" | "store" | null | Error = null): Promise<void> {
  vi.resetModules();
  io = ipc();
  io.handlers.updates_managed_externally = () => (managed instanceof Error ? Promise.reject(managed.message) : managed);
  m = await import("./updates.svelte");
  ({ settings } = await import("./settings.svelte"));
  ({ toasts } = await import("./toast.svelte"));
  await (await import("./i18n.svelte")).ready;
  await settle();
}

/** download sends the given events in order; progress after each event is recorded */
function fakeUpdate(events: DownloadEvent[], fail?: string) {
  const seen: (number | null)[] = [];
  const u = {
    version: "9.9.9",
    install: vi.fn(async () => {}),
    download: vi.fn(async (cb: (e: DownloadEvent) => void) => {
      for (const e of events) {
        cb(e);
        seen.push(m.updates.progress);
      }
      if (fail) throw fail;
    }),
  };
  return { u: u as unknown as Update, seen, fn: u.download, install: u.install };
}

beforeEach(async () => {
  localStorage.clear();
  stubMatchMedia();
  h.check.mockReset().mockResolvedValue(null);
  h.relaunch.mockReset().mockResolvedValue(undefined);
  await load();
});
afterEach(() => {
  clearMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Class instance: $state proxies plain objects, which breaks identity comparison */
const handle = (version: string, close: () => Promise<void>) =>
  new (class {
    version = version;
    close = close;
  })() as unknown as Update;

describe("checkNow", () => {
  it("checks with a 30 s timeout; the found version is stored and the next check looks for a new version", async () => {
    // a real Update is a class instance: $state does not wrap it in a proxy
    const close = vi.fn().mockResolvedValue(undefined);
    const u1 = new (class {
      version = "2.0.0";
      close = close;
    })() as unknown as Update;
    const u2 = new (class {
      version = "2.1.0";
    })() as unknown as Update;
    h.check.mockResolvedValueOnce(u1).mockResolvedValueOnce(u2);
    expect(await m.checkNow()).toBe(u1);
    expect(h.check).toHaveBeenCalledWith({ timeout: 30_000 });
    expect(m.updates.available).toBe(u1);
    expect(await m.checkNow()).toBe(u2);
    expect(m.updates.available).toBe(u2);
    expect(close).toHaveBeenCalledOnce();
    expect(h.check).toHaveBeenCalledTimes(2);
  });

  it("null if there is no new version; checking is true during the check", async () => {
    const d = deferred<null>();
    h.check.mockReturnValue(d.promise);
    const p = m.checkNow();
    await settle();
    expect(m.updates.checking).toBe(true);
    d.resolve(null);
    expect(await p).toBeNull();
    expect(m.updates.checking).toBe(false);
  });

  it("the error is thrown to the caller, checking is reset", async () => {
    h.check.mockRejectedValue(new Error("no network"));
    await expect(m.checkNow()).rejects.toThrow("no network");
    expect(m.updates.checking).toBe(false);
  });

  it("concurrent checkNow calls share one check", async () => {
    const d = deferred<Update | null>();
    h.check.mockReturnValue(d.promise);
    const p1 = m.checkNow();
    const p2 = m.checkNow();
    await settle();
    expect(h.check).toHaveBeenCalledOnce();
    const u = new (class {
      version = "3.0.0";
      close = vi.fn().mockResolvedValue(undefined);
    })() as unknown as Update;
    d.resolve(u);
    expect(await p1).toBe(u);
    expect(await p2).toBe(u);
  });

  it("close() is called before the previous available is overwritten", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const old = new (class {
      version = "1.0.0";
      close = close;
    })() as unknown as Update;
    const next = new (class {
      version = "2.0.0";
      close = vi.fn().mockResolvedValue(undefined);
    })() as unknown as Update;
    const d = deferred<Update | null>();
    h.check.mockReturnValue(d.promise);
    const p = m.checkNow();
    await settle();
    m.updates.available = old;
    d.resolve(next);
    expect(await p).toBe(next);
    expect(close).toHaveBeenCalledOnce();
  });
  it("while downloading, the download is not interrupted; the check runs once it ends", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const d = deferred<void>();
    const cur = Object.assign(handle("2.0.0", close), { download: vi.fn(() => d.promise) });
    m.updates.available = cur;
    const dl = m.downloadInBackground();
    expect(m.updates.phase).toBe("downloading");
    expect(await m.checkNow()).toBe(cur);
    expect(h.check).not.toHaveBeenCalled();
    d.resolve();
    await dl;
    await settle();
    expect(h.check).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    expect(m.updates.phase).toBe("ready");
  });

  it("ready: the same version keeps the downloaded update, the duplicate is closed", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const cur = handle("2.0.0", close);
    const dupClose = vi.fn().mockResolvedValue(undefined);
    h.check.mockResolvedValue(handle("2.0.0", dupClose));
    m.updates.available = cur;
    m.updates.phase = "ready";
    expect(await m.checkNow()).toBe(cur);
    expect(close).not.toHaveBeenCalled();
    expect(dupClose).toHaveBeenCalledOnce();
    expect(m.updates.phase).toBe("ready");
  });

  it.each([false, true])("ready: a newer version replaces the downloaded one (auto download %s)", async (auto) => {
    settings.autoDownloadUpdates = auto;
    const close = vi.fn().mockResolvedValue(undefined);
    m.updates.available = handle("2.0.0", close);
    m.updates.phase = "ready";
    m.updates.progress = 1;
    localStorage.setItem("xaxa.whatsNew", JSON.stringify({ version: "2.0.0", notes: "old notes" }));
    const download = vi.fn().mockResolvedValue(undefined);
    const next = Object.assign(handle("3.0.0", vi.fn()), { download, body: "new notes" });
    h.check.mockResolvedValue(next);
    expect(await m.checkNow()).toBe(next);
    expect(close).toHaveBeenCalledOnce();
    expect(m.updates.available).toBe(next);
    expect(m.takeWhatsNew("2.0.0")).toBeNull();
    if (auto) {
      expect(download).toHaveBeenCalledOnce();
      await settle();
      expect(m.updates.phase).toBe("ready");
      expect(m.takeWhatsNew("3.0.0")).toBe("new notes");
    } else {
      expect(download).not.toHaveBeenCalled();
      expect(m.updates).toMatchObject({ phase: "idle", progress: null });
    }
  });

  it("installed: a newer version is remembered for after the restart, the installed one is kept", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const cur = handle("2.0.0", close);
    const nextClose = vi.fn().mockResolvedValue(undefined);
    h.check.mockResolvedValue(handle("3.0.0", nextClose));
    m.updates.available = cur;
    m.updates.phase = "installed";
    expect(await m.checkNow()).toBe(cur);
    expect(m.updates).toMatchObject({ phase: "installed", newer: "3.0.0" });
    expect(close).not.toHaveBeenCalled();
    expect(nextClose).toHaveBeenCalledOnce();
  });

  it("if a download starts during the check, the current update is kept and the new result closed", async () => {
    const cur = handle("2.0.0", vi.fn().mockResolvedValue(undefined));
    const nextClose = vi.fn().mockResolvedValue(undefined);
    const next = handle("3.0.0", nextClose);
    const d = deferred<Update | null>();
    h.check.mockReturnValue(d.promise);
    m.updates.available = cur;
    const p = m.checkNow();
    await settle();
    m.updates.phase = "downloading";
    d.resolve(next);
    expect(await p).toBe(cur);
    expect(m.updates.available).toBe(cur);
    expect(nextClose).toHaveBeenCalledOnce();
  });
});

describe("installation updated by a package manager (Arch) or portable mode", () => {
  beforeEach(() => load("external"));

  it("marked managed; a manual check is rejected with an explanatory message", async () => {
    expect(m.updates.managed).toBe(true);
    await expect(m.checkNow()).rejects.toThrow(MANAGED_TEXT);
    expect(h.check).not.toHaveBeenCalled();
  });

  it("never runs the automatic check", async () => {
    settings.checkUpdates = true;
    await m.autoCheck();
    expect(h.check).not.toHaveBeenCalled();
  });

  it("treated as unmanaged if the command fails", async () => {
    await load(new Error("no command"));
    expect(m.updates.managed).toBe(false);
    await m.checkNow();
    expect(h.check).toHaveBeenCalledOnce();
  });
});

describe("installed from a .deb/.rpm (no repository)", () => {
  beforeEach(() => load("package"));

  it("still checks; a found update is announced but never downloaded or installed", async () => {
    expect(m.updates.managed).toBe(true);
    expect(m.updates.packaged).toBe(true);
    const { u, fn } = fakeUpdate([{ event: "Finished" }]);
    const download = vi.fn();
    Object.assign(u, { download });
    h.check.mockResolvedValue(u);
    settings.checkUpdates = true;
    settings.autoDownloadUpdates = true;
    await m.autoCheck();
    expect(h.check).toHaveBeenCalledOnce();
    expect(m.updates.available?.version).toBe("9.9.9");
    await m.downloadInBackground();
    await m.downloadAndInstall();
    expect(download).not.toHaveBeenCalled();
    expect(fn).not.toHaveBeenCalled();
    expect(m.updates.phase).toBe("idle");
  });

  it("up to date: nothing is announced", async () => {
    settings.checkUpdates = true;
    await m.autoCheck();
    expect(h.check).toHaveBeenCalledOnce();
    expect(m.updates.available).toBeNull();
  });

  it("respects a declined update check", async () => {
    settings.checkUpdates = false;
    await m.autoCheck();
    expect(h.check).not.toHaveBeenCalled();
  });
});

describe("automatic check", () => {
  it.each([null, false])("does not check while checkUpdates = %s", async (v) => {
    settings.checkUpdates = v;
    await m.autoCheck();
    expect(h.check).not.toHaveBeenCalled();
  });

  it("checks if allowed; an error is skipped silently (no toast)", async () => {
    settings.checkUpdates = true;
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    h.check.mockRejectedValue("dev build");
    const before = toasts.length;
    await m.autoCheck();
    expect(h.check).toHaveBeenCalledOnce();
    expect(debug).toHaveBeenCalledWith("update check failed:", "dev build");
    expect(toasts.length).toBe(before);
  });

  it("a failed automatic check is tried again after an hour, not a day", async () => {
    vi.useFakeTimers();
    settings.checkUpdates = true;
    vi.spyOn(console, "debug").mockImplementation(() => {});
    h.check.mockRejectedValueOnce("offline");
    await m.autoCheck();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(h.check).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    expect(h.check).toHaveBeenCalledTimes(2);
  });

  it("does not start a new check while one is running", async () => {
    settings.checkUpdates = true;
    const d = deferred<null>();
    h.check.mockReturnValue(d.promise);
    const first = m.checkNow();
    await settle();
    await m.autoCheck();
    expect(h.check).toHaveBeenCalledOnce();
    d.resolve(null);
    await first;
  });

  it("startAutoChecks: once after 10 s, then every 24 h; a second call adds no timer", async () => {
    vi.useFakeTimers();
    settings.checkUpdates = true;
    m.startAutoChecks();
    m.startAutoChecks();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(h.check).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.check).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(DAY - 10_000 - 1);
    expect(h.check).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.check).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(DAY);
    expect(h.check).toHaveBeenCalledTimes(3);
  });

  it("timers don't check if permission is revoked later", async () => {
    vi.useFakeTimers();
    settings.checkUpdates = false;
    m.startAutoChecks();
    await vi.advanceTimersByTimeAsync(DAY + 10_000);
    expect(h.check).not.toHaveBeenCalled();
  });
});

describe("download and install", () => {
  it("does nothing if there is no update", async () => {
    await m.downloadAndInstall();
    expect(m.updates.phase).toBe("idle");
  });

  it("progress ratio if the size is known, never above 1; installed when done", async () => {
    const { u, seen } = fakeUpdate([
      { event: "Started", data: { contentLength: 1000 } },
      { event: "Progress", data: { chunkLength: 250 } },
      { event: "Progress", data: { chunkLength: 500 } },
      { event: "Progress", data: { chunkLength: 400 } },
      { event: "Finished" },
    ]);
    m.updates.available = u;
    await m.downloadAndInstall();
    expect(seen).toEqual([null, 0.25, 0.75, 1, 1]);
    expect(m.updates.phase).toBe("installed");
  });

  it("progress stays null if the size is unknown, 1 at the end", async () => {
    const { u, seen } = fakeUpdate([
      { event: "Started", data: {} },
      { event: "Progress", data: { chunkLength: 100 } },
      { event: "Finished" },
    ]);
    m.updates.available = u;
    await m.downloadAndInstall();
    expect(seen).toEqual([null, null, 1]);
  });

  it("downloading while the download runs; a second call is ignored", async () => {
    const d = deferred<void>();
    const fn = vi.fn(() => d.promise);
    m.updates.available = { download: fn, install: vi.fn(async () => {}) } as unknown as Update;
    m.updates.progress = 0.5;
    const p = m.downloadAndInstall();
    expect(m.updates.phase).toBe("downloading");
    expect(m.updates.progress).toBeNull();
    await m.downloadAndInstall();
    expect(fn).toHaveBeenCalledOnce();
    d.resolve();
    await p;
    expect(m.updates.phase).toBe("installed");
  });

  it("an error becomes a toast; the state returns to a retryable one", async () => {
    const { u, fn } = fakeUpdate([{ event: "Started", data: { contentLength: 10 } }, { event: "Progress", data: { chunkLength: 5 } }], "invalid signature");
    m.updates.available = u;
    await m.downloadAndInstall();
    expect(m.updates).toMatchObject({ phase: "idle", progress: null });
    expect(toasts.at(-1)).toMatchObject({ kind: "error", message: "Could not install the update: invalid signature" });
    await m.downloadAndInstall();
    expect(fn).toHaveBeenCalledTimes(2);
  });
});

describe("install", () => {
  it.each(["idle", "ready"] as const)("settles like quitting first (phase %s): on Windows the installer ends the app", async (phase) => {
    const order: string[] = [];
    const { u, fn, install } = fakeUpdate([{ event: "Finished" }]);
    install.mockImplementation(async () => void order.push("install"));
    const app = await import("./app.svelte");
    const hook = async () => void order.push("beforeQuit");
    app.beforeQuit.add(hook);
    m.updates.available = u;
    m.updates.phase = phase;
    try {
      await m.downloadAndInstall();
    } finally {
      app.beforeQuit.delete(hook);
    }
    expect(order).toEqual(["beforeQuit", "install"]);
    expect(fn).toHaveBeenCalledTimes(phase === "idle" ? 1 : 0);
    expect(m.updates.phase).toBe("installed");
  });
});

describe("the quit question", () => {
  const asked = () => io.of("plugin:dialog|message").length;
  let app: typeof import("./app.svelte");
  beforeEach(async () => {
    app = await import("./app.svelte");
    app.unsavedEditors.push("c1");
  });
  afterEach(() => void (app.unsavedEditors.length = 0));

  it("Restart asks about unsaved work first, once", async () => {
    let answer!: (v: string) => void;
    io.handlers["plugin:dialog|message"] = () => new Promise((r) => (answer = r));
    const first = m.restart();
    await settle();
    // Closing the window meanwhile is the same question
    await app.requestQuit();
    expect(asked()).toBe(1);
    answer("No");
    await first;
    expect(h.relaunch).not.toHaveBeenCalled();
    expect(io.of("app_quit")).toEqual([]);

    io.handlers["plugin:dialog|message"] = () => "Yes";
    await m.restart();
    expect(h.relaunch).toHaveBeenCalledOnce();
  });

  it("the Windows install asks before it ends the app; the download is kept", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    io.handlers["plugin:dialog|message"] = () => "No";
    const { u, fn, install } = fakeUpdate([{ event: "Finished" }]);
    m.updates.available = u;
    await m.downloadAndInstall();
    expect(asked()).toBe(1);
    expect(install).not.toHaveBeenCalled();
    expect(m.updates.phase).toBe("ready");

    io.handlers["plugin:dialog|message"] = () => "Yes";
    await m.downloadAndInstall();
    expect(fn).toHaveBeenCalledOnce();
    expect(install).toHaveBeenCalledOnce();
  });

  it("elsewhere the install does not end the app and does not ask", async () => {
    const { u, install } = fakeUpdate([]);
    m.updates.available = u;
    await m.downloadAndInstall();
    expect(asked()).toBe(0);
    expect(install).toHaveBeenCalledOnce();
  });
});

describe("restart", () => {
  it("calls relaunch", async () => {
    await m.restart();
    expect(h.relaunch).toHaveBeenCalledOnce();
  });

  it("settles like quitting first (pending deletes, session, scrollback, history)", async () => {
    const order: string[] = [];
    const app = await import("./app.svelte");
    const hook = async () => void order.push("beforeQuit");
    app.beforeQuit.add(hook);
    h.relaunch.mockImplementation(async () => void order.push("relaunch"));
    try {
      await m.restart();
    } finally {
      app.beforeQuit.delete(hook);
    }
    expect(order).toEqual(["beforeQuit", "relaunch"]);
  });

  it("an error is reported", async () => {
    h.relaunch.mockRejectedValue("permission denied");
    await m.restart();
    expect(toasts.at(-1)).toMatchObject({ kind: "error", message: "Could not restart: permission denied" });
  });
});

describe("links and release notes", () => {
  it("the bug report URL opens the issue form with only the version and OS prefilled", () => {
    const url = new URL(m.bugReportUrl("1.2.3 &x=<y>"));
    expect(url.origin + url.pathname).toBe(`${m.REPO_URL}/issues/new`);
    expect([...url.searchParams.keys()]).toEqual(["template", "version", "os"]);
    expect(url.searchParams.get("template")).toBe("bug_report.yml");
    expect(url.searchParams.get("version")).toBe("1.2.3 &x=<y>");
    expect(url.searchParams.get("os")).toMatch(/^(Linux|macOS|Windows)$/);
  });

  it("a portable Windows build also prefills the install type", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    await load("external");
    const url = new URL(m.bugReportUrl("1.2.3"));
    expect(url.searchParams.get("os")).toBe("Windows");
    expect(url.searchParams.get("install")).toBe("Windows portable (.zip)");
  });

  it("a Microsoft Store install is managed and leaves the install type empty", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    await load("store");
    expect(m.updates).toMatchObject({ managed: true, packaged: false, store: true });
    expect(new URL(m.bugReportUrl("1.2.3")).searchParams.get("install")).toBeNull();
  });

  it("a managed Linux install leaves the install type empty", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await load("package");
    expect(new URL(m.bugReportUrl("1.2.3")).searchParams.has("install")).toBe(false);
  });

  it("notes of an installed update are kept for that version and read once", async () => {
    const { u } = fakeUpdate([{ event: "Finished" }]);
    (u as { body?: string }).body = " Notes ";
    m.updates.available = u;
    await m.downloadAndInstall();
    expect(m.takeWhatsNew("1.0.0")).toBeNull();
    expect(m.takeWhatsNew("9.9.9")).toBe("Notes");
    expect(m.takeWhatsNew("9.9.9")).toBeNull();
  });
});
