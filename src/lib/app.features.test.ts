// app.svelte.ts: broadcast input, folder sync, session logs, recording, term-exit, and quick connect
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import type { ConnectResult, Profile } from "./api";
import { OSC7_HOOK } from "./shell";
import { type Snippet } from "./snippets";
import { answering, deferred, disposeApp, loadApp, settle, type AppCtx } from "./test-utils";

let a: AppCtx;

const prof = (id: string, extra: Partial<Profile> = {}): Profile => ({
  id,
  name: `server-${id}`,
  group: null,
  host: `${id}.example`,
  port: 22,
  username: "root",
  auth: "password",
  keyPath: null,
  jumpProfileId: null,
  hasSecret: true,
  ...extra,
});

beforeEach(async () => {
  localStorage.clear();
  vi.useFakeTimers();
  a = await loadApp();
});
afterEach(async () => {
  await disposeApp(a);
  clearMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const tab = (i = -1) => a.app.tabs.at(i)!;
const lastToast = () => a.toasts.at(-1);
/** Opens an SSH tab that returns connected */
async function sshTab(p = prof("p1"), connId = "c1") {
  a.io.handlers.ssh_connect = () => ({ status: "connected", connId });
  await a.openProfile(p, "ssh");
  return tab();
}

describe("broadcast input", () => {
  function threePanes() {
    a.openLocal(null);
    a.splitPane(tab());
    a.openLocal(null);
    const [p1, p2, p3] = a.app.tabs.flatMap((t) => t.panes);
    a.setPaneTerm(p1, "t1");
    a.setPaneTerm(p2, "t2");
    a.setPaneTerm(p3, "t3");
    return [p1, p2, p3];
  }
  const writes = () => a.io.of("term_write").map((x) => [x.termId, x.data]);

  it("the draft goes only to the selected targets and rejects old session ids", async () => {
    threePanes();
    a.broadcastAll();
    expect(a.draftTargets().map((t) => t.id)).toEqual(["t2", "t3"]);
    expect(a.sendDraft(["t2", "eski"], "pwd", true)).toBe(false);
    expect(a.sendDraft(["t3"], "pwd\n", false)).toBe(false);
    expect(a.sendDraft(["t3"], "pwd", false)).toBe(true);
    expect(a.sendDraft(["t2"], "ls", true)).toBe(true);
    await settle();
    expect(writes()).toEqual([["t3", "pwd"], ["t2", "ls\r"]]);
  });

  it("while off writes only to that pane", async () => {
    const [p1] = threePanes();
    a.sendInput(p1, "ls\r");
    await settle();
    expect(writes()).toEqual([["t1", "ls\r"]]);
  });

  it("when on, only the active tab's panes join; background tabs stay safe", async () => {
    const [p1, p2, p3] = threePanes();
    // Tab 2 (p3) active, Tab 1 (p1, p2) in the background
    a.setJoined(p3, false);
    a.setMultiExec(true);
    expect(p3.joined).toBe(true);
    expect(p1.joined).toBe(false);
    expect(p2.joined).toBe(false);
    expect(a.joinedCount()).toBe(1);

    // If the user joins background p1 manually, input goes there too
    a.setJoined(p1, true);
    expect(a.joinedCount()).toBe(2);
    a.sendInput(p1, "x");
    a.sendInput(p2, "y");
    await settle();
    expect(writes()).toEqual([["t1", "x"], ["t3", "x"], ["t2", "y"]]);
  });

  it("a pane without a terminal is skipped and not counted; a write error is ignored silently", async () => {
    const [p1, p2] = threePanes();
    // Activate the first tab (p1, p2 are here)
    a.app.activeId = a.app.tabs[0].id;
    a.markExited(p2, 0);
    a.setMultiExec(true);
    expect(a.joinedCount()).toBe(1);
    const before = a.toasts.length;
    a.io.handlers.term_write = () => Promise.reject("closed");
    a.sendInput(p1, "x");
    await settle();
    expect(writes()).toEqual([["t1", "x"]]);
    expect(a.toasts.length).toBe(before);
  });

  it("broadcast input doesn't reach hidden panes", async () => {
    a.openLocal(null);
    const t = tab();
    a.setLayout(t, { cols: 2, rows: 1 });
    a.setMultiExec(true);
    const [p1, p2] = t.panes;
    a.setPaneTerm(p1, "t1");
    a.setPaneTerm(p2, "t2");
    a.setLayout(t, { cols: 1, rows: 1 });
    expect(a.joinedCount()).toBe(1);
    a.sendInput(p1, "rm -rf build\r");
    await settle();
    expect(writes()).toEqual([["t1", "rm -rf build\r"]]);
  });

  it("setMultiExec(false) doesn't change membership", () => {
    const [, , p3] = threePanes();
    a.setJoined(p3, false);
    a.setMultiExec(false);
    expect(p3.joined).toBe(false);
  });

  it("doesn't broadcast to a pane hidden while zoomed", async () => {
    a.openLocal(null);
    const t = tab();
    a.setLayout(t, { cols: 2, rows: 1 });
    const [p1, p2] = t.panes;
    a.setPaneTerm(p1, "t1");
    a.setPaneTerm(p2, "t2");
    a.setMultiExec(true);

    t.zoomed = p1.id;
    a.focusAdjacentPane(t, 1);
    expect(t.focusedPane).toBe(p1.id);
    a.sendInput(p1, "test");
    await settle();
    expect(writes()).toEqual([["t1", "test"]]);
    expect(a.joinedCount()).toBe(1);
  });

  it("runSnippet: {{variable}} values are asked; nothing is sent on cancel", async () => {
    threePanes();
    const run = a.runSnippet("systemctl restart {{svc}} && journalctl -u {{svc}}", true, "Restart");
    const p = a.prompt.current!;
    expect(p).toMatchObject({ type: "vars", name: "Restart", vars: ["svc"] });
    a.answer(p, { svc: "nginx" });
    await run;
    const cancelled = a.runSnippet("echo {{x}}", true);
    a.answer(a.prompt.current!, null);
    await cancelled;
    await settle();
    expect(writes()).toEqual([["t3", "systemctl restart nginx && journalctl -u nginx\r"]]);
  });

  it("runSnippet: after its questions the command goes to the terminal it was started for, or nowhere", async () => {
    const [p1] = threePanes();
    const [one, two] = a.app.tabs;
    a.app.activeId = one.id;
    const started = a.focusedPane(one)!;
    const run = a.runSnippet("echo {{x}}", true);
    a.app.activeId = two.id;
    a.answer(a.prompt.current!, { x: "1" });
    await run;
    await settle();
    expect(writes()).toEqual([[started.termId, "echo 1\r"]]);

    a.app.activeId = one.id;
    a.focusPane(one, p1);
    const gone = a.runSnippet("echo {{x}}", true);
    a.closePane(one, p1.id);
    a.answer(a.prompt.current!, { x: "2" });
    await gone;
    await settle();
    expect(writes()).toHaveLength(1);
    expect(lastToast()?.message).toBe("Not sent: the terminal it was meant for has closed.");
  });

  it("runSnippet: a shell that was restarted in its pane during the questions gets nothing", async () => {
    const [p1] = threePanes();
    a.app.activeId = a.app.tabs[0].id;
    a.focusPane(a.app.tabs[0], p1);
    const run = a.runSnippet("echo {{x}}", true);
    a.setPaneTerm(p1, "t9");
    a.answer(a.prompt.current!, { x: "1" });
    await run;
    await settle();
    expect(writes()).toEqual([]);
    expect(lastToast()?.message).toBe("Not sent: the terminal it was meant for has closed.");
  });

  it("runSnippet: a risky or multi-line command asks before it runs on a production pane", async () => {
    threePanes();
    a.setTabColor(tab(), "red");
    expect(await answering(a, a.runSnippet("sudo reboot", true, "Reboot"), false)).toContain("production session");
    expect(await answering(a, a.runSnippet("a\nb", false), false)).not.toBeNull();
    expect(await answering(a, a.runSnippet("uptime", true), false)).toBeNull();
    expect(await answering(a, a.runSnippet("sudo reboot", false), false)).toBeNull(); // only typed, not run
    await answering(a, a.runSnippet("sudo reboot", true), true);
    await settle();
    expect(writes()).toEqual([["t3", "uptime\r"], ["t3", "sudo reboot"], ["t3", "sudo reboot\r"]]);
  });

  it("a pane that reconnects while a broadcast line is typed gets nothing until the next line", async () => {
    const [p1, p2, p3] = threePanes();
    a.setMultiExec(true);
    for (const p of [p1, p2, p3]) a.setJoined(p, true);
    a.app.tabs[0].layout = { cols: 2, rows: 1 };
    a.sendInput(p1, "rm old", true, true);
    await settle();
    a.setPaneTerm(p2, "t2b");
    for (const data of [".log\r", "ls\r"]) {
      a.sendInput(p1, data, true, true);
      await settle();
    }
    const got = (id: string) => writes().filter(([t]) => t === id).map(([, d]) => d);
    expect(got("t1")).toEqual(["rm old", ".log\r", "ls\r"]);
    expect(got("t3")).toEqual(["rm old", ".log\r", "ls\r"]);
    expect(got("t2b")).toEqual(["ls\r"]);
  });

  it("the pane typed into gets a new line when its own shell was replaced in the middle of one (Ctrl+D)", async () => {
    const [p1, p2, p3] = threePanes();
    a.setMultiExec(true);
    for (const p of [p1, p2, p3]) a.setJoined(p, true);
    a.app.tabs[0].layout = { cols: 2, rows: 1 };
    a.sendInput(p1, "\x04", true, true);
    await settle();
    a.setPaneTerm(p1, "t1b");
    a.setPaneTerm(p2, "t2b");
    a.sendInput(p1, "ls\r", true, true);
    await settle();
    const got = (id: string) => writes().filter(([t]) => t === id).map(([, d]) => d);
    expect([got("t1b"), got("t2b"), got("t3")]).toEqual([["ls\r"], ["ls\r"], ["\x04", "ls\r"]]);
  });

  it("runSnippet: warns without a terminal", () => {
    a.runSnippet("ls", true);
    expect(lastToast()?.message).toBe("Open a terminal first");
    a.openLocal(null);
    a.runSnippet("ls", true);
    expect(a.io.of("term_write")).toEqual([]);
  });

  it("runSnippet: line breaks become CR, execute adds Enter; goes to the focused pane", async () => {
    const [, , p3] = threePanes();
    a.runSnippet("a\nb\r\nc", true);
    a.runSnippet("d", false);
    await settle();
    expect(writes()).toEqual([["t3", "a\rb\rc\r"], ["t3", "d"]]);
    expect(a.focusedPane(tab())).toBe(p3);
  });

  it("runSnippet: with broadcast input goes to all joined panes of the active tab", async () => {
    threePanes();
    a.app.activeId = a.app.tabs[0].id;
    a.setMultiExec(true);
    a.runSnippet("uptime", true);
    await settle();
    expect(writes()).toEqual([["t1", "uptime\r"], ["t2", "uptime\r"]]);
  });

  it("runSnippet: broadcast false sends only to the focused pane even with multi-exec on", async () => {
    threePanes();
    a.app.activeId = a.app.tabs[0].id;
    a.setMultiExec(true);
    a.runSnippet("uptime", true, "Up", { broadcast: false });
    await settle();
    expect(writes()).toEqual([["t2", "uptime\r"]]);
  });

  it("runSnippet: if the focused pane was removed from the group the command goes only to it (same rule as sendInput)", async () => {
    const [, , p3] = threePanes();
    a.setMultiExec(true);
    a.setJoined(p3, false);
    a.runSnippet("rm -rf ./build", true);
    await settle();
    expect(writes()).toEqual([["t3", "rm -rf ./build\r"]]);
  });
});

describe("folder sync (OSC 7)", () => {
  it("enableCwdReport writes the hook to the focused terminal; an error is reported", async () => {
    a.openLocal(null);
    a.enableCwdReport(tab());
    a.setPaneTerm(tab().panes[0], "t1");
    a.enableCwdReport(tab());
    await settle();
    expect(a.io.of("term_write")).toEqual([{ termId: "t1", data: OSC7_HOOK }]);
    a.io.handlers.term_write = () => Promise.reject("closed");
    a.enableCwdReport(tab());
    await settle();
    expect(lastToast()).toMatchObject({ kind: "error", message: "closed" });
  });

  it("cdFocusedPane: doesn't write for the same folder, rejects an unsafe name, otherwise sends a safe cd", async () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.cdFocusedPane(tab(), "/srv");
    a.setPaneTerm(p, "t1");
    a.setPaneCwd(p, "/srv");
    a.cdFocusedPane(tab(), "/srv");
    a.cdFocusedPane(tab(), "/a\nrm -rf ~");
    expect(lastToast()).toMatchObject({ kind: "error", message: "This folder name can't be sent to the terminal" });
    a.cdFocusedPane(tab(), "/it's here");
    await settle();
    expect(a.io.of("term_write")).toEqual([{ termId: "t1", data: " cd -- '/it'\\''s here'\r" }]);
    a.io.handlers.term_write = () => Promise.reject("closed");
    a.cdFocusedPane(tab(), "/b");
    await settle();
    expect(lastToast()?.message).toBe("closed");
  });
});

describe("automatic session logs", () => {
  it("autoLogFor: only SSH/Telnet profiles with autoLog; sends the log settings and the local UTC offset", async () => {
    const web = prof("p1", { name: "web 01", autoLog: true });
    const sw = prof("t1", { protocol: "telnet", port: 23, autoLog: true });
    a.app.profiles = [web, prof("p2"), sw];
    Object.assign(a.settings, { autoLogDir: "/home/u/audit", autoLogPlain: false, autoLogTimestamps: false });
    const ssh = await sshTab(web);
    const pane = ssh.panes[0];
    expect(a.autoLogFor(ssh, pane)).toEqual({
      name: "web 01",
      dir: "/home/u/audit",
      plain: false,
      timestamps: false,
      utcOffsetMin: -new Date().getTimezoneOffset(),
    });
    // A pane with its own source follows that source's profile
    pane.source = { kind: "ssh", connId: "c2", profileId: "p2", title: "server-p2" };
    expect(a.autoLogFor(ssh, pane)).toBeUndefined();
    pane.source = { kind: "ssh", connId: "c2", profileId: "p1", title: "web 01" };
    expect(a.autoLogFor(ssh, pane)).toMatchObject({ name: "web 01" });
    pane.source = { kind: "local", shell: null, title: "sh" };
    expect(a.autoLogFor(ssh, pane)).toBeUndefined();

    await a.openProfile(sw);
    expect(tab().telnet).toEqual({ host: "t1.example", port: 23, profileId: "t1" });
    expect(a.autoLogFor(tab(), tab().panes[0])).toMatchObject({ name: "server-t1" });
    // Turning the option off applies to the next session
    a.app.profiles[2].autoLog = false;
    expect(a.autoLogFor(tab(), tab().panes[0])).toBeUndefined();
    a.openLocal(null);
    expect(a.autoLogFor(tab(), tab().panes[0])).toBeUndefined();
  });

  it("setPaneLogPath keeps the file for the tooltip; null drops the badge; another shell or a stop is ignored", () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1", true);
    a.setPaneLogPath(p, "t0", "/home/u/old.log");
    expect(p.logPath).toBeNull();
    a.setPaneLogPath(p, "t1", "/home/u/a.log");
    expect(p).toMatchObject({ logging: true, logPath: "/home/u/a.log" });
    a.setPaneLogPath(p, "t1", null);
    expect(p.logging).toBe(false);
    a.setPaneTerm(p, "t2", true);
    a.stopSessionLog(p);
    a.setPaneLogPath(p, "t2", "/home/u/b.log");
    expect(p.logging).toBe(false);
  });

  it("FTP profiles open no terminal, so nothing is logged", () => {
    void a.openProfile(prof("f1", { protocol: "ftp", port: 21, autoLog: true }));
    expect(tab().kind).toBe("ftp");
    expect(tab().panes).toEqual([]);
  });

  it("setPaneTerm(autoLogging) shows the recording; stopping and an early exit stop it like a manual recording", async () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1", true);
    expect(p.logging).toBe(true);
    a.stopSessionLog(p);
    expect(a.io.of("session_log_stop")).toEqual([{ termId: "t1" }]);
    expect(p.logging).toBe(false);

    a.handleTermExit({ termId: "t2", code: 0, reason: null });
    a.setPaneTerm(p, "t2", true);
    expect(p).toMatchObject({ logging: false, exited: true });
  });
});

describe("session recording", () => {
  beforeEach(() => {
    vi.setSystemTime(new Date(2026, 0, 2, 3, 4, 5));
  });

  it("warns without a terminal", async () => {
    a.openLocal(null);
    await a.startSessionLog(tab(), tab().panes[0], false);
    expect(lastToast()?.message).toBe("Terminal isn't open");
  });

  it("a second click while the file is being chosen opens no second dialog", async () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1");
    let choose = (_: null) => {};
    a.io.handlers["plugin:dialog|save"] = () => new Promise((r) => (choose = r as typeof choose));
    const first = a.startSessionLog(tab(), p, true);
    await a.startSessionLog(tab(), p, true);
    expect(a.io.of("plugin:dialog|save")).toHaveLength(1);
    choose(null);
    await first;
    a.io.handlers["plugin:dialog|save"] = () => null;
    await a.startSessionLog(tab(), p, true);
    expect(a.io.of("plugin:dialog|save")).toHaveLength(2);
  });

  it("recording starts once a file is chosen; the file name is safe and timestamped", async () => {
    a.openLocal({ id: "/bin/sh", name: 'root@h: "x"/y', path: "/bin/sh", args: [] });
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1");
    a.io.handlers["plugin:dialog|save"] = () => "/home/u/k.log";
    await a.startSessionLog(tab(), p, true);
    expect(a.io.of("plugin:dialog|save")).toEqual([
      {
        options: {
          title: "Save session",
          defaultPath: "root@h_x_y-20260102-030405.log",
          filters: [{ name: "Log file", extensions: ["log", "txt"] }],
        },
      },
    ]);
    expect(a.io.of("session_log_start")).toEqual([{ termId: "t1", path: "/home/u/k.log", plain: true }]);
    expect(p.logging).toBe(true);
  });

  it("the started recording's id is kept, so a replaced recording's late error is told apart", async () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1", true);
    a.io.handlers["plugin:dialog|save"] = () => "/home/u/k.log";
    a.io.handlers.session_log_start = () => 5;
    await a.startSessionLog(tab(), p, true);
    expect(p).toMatchObject({ logging: true, logId: 5 });
    // The automatic recording it replaced (no id known to the UI) fails while finishing
    a.sessionLogFailed(p, { termId: "t1", logId: 4, message: "Disk full" });
    expect(p.logging).toBe(true);
    expect(lastToast()).toMatchObject({ kind: "error", message: "Disk full" });
  });

  it("doesn't start if the dialog is cancelled or the terminal changes meanwhile", async () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1");
    a.io.handlers["plugin:dialog|save"] = () => null;
    await a.startSessionLog(tab(), p, false);
    a.io.handlers["plugin:dialog|save"] = () => {
      a.setPaneTerm(p, "t2");
      return "/k.log";
    };
    await a.startSessionLog(tab(), p, false);
    expect(a.io.of("session_log_start")).toEqual([]);
    expect(p.logging).toBe(false);
  });

  it("a start error is reported", async () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1");
    a.io.handlers["plugin:dialog|save"] = () => "/k.log";
    a.io.handlers.session_log_start = () => Promise.reject("permission denied");
    await a.startSessionLog(tab(), p, false);
    expect(p.logging).toBe(false);
    expect(lastToast()).toMatchObject({ kind: "error", message: "Couldn't start recording: permission denied" });
  });

  it("if the terminal changes while recording starts, the old recording is stopped", async () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1");
    a.io.handlers["plugin:dialog|save"] = () => "/k.log";
    const pending = deferred<void>();
    a.io.handlers.session_log_start = () => pending.promise;
    const starting = a.startSessionLog(tab(), p, false);
    await settle();
    expect(a.io.of("session_log_start")).toHaveLength(1);

    a.setPaneTerm(p, "t2");
    pending.resolve();
    await starting;

    expect(p.logging).toBe(false);
    expect(a.io.of("session_log_stop")).toEqual([{ termId: "t1" }]);
  });

  it("stopSessionLog stops only while recording; an error is reported", async () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1");
    a.stopSessionLog(p);
    p.logging = true;
    a.io.handlers.session_log_stop = () => Promise.reject("missing");
    a.stopSessionLog(p);
    await settle();
    expect(a.io.of("session_log_stop")).toEqual([{ termId: "t1" }]);
    expect(p.logging).toBe(false);
    expect(lastToast()?.message).toBe("missing");
  });

  it("sessionLogFailed drops the current recording and reports it", () => {
    a.openLocal(null);
    const p = tab().panes[0];
    Object.assign(p, { logging: true, logId: 3 });
    a.sessionLogFailed(p, { termId: "t1", logId: 3, message: "Disk full" });
    expect(p.logging).toBe(false);
    expect(lastToast()).toMatchObject({ kind: "error", message: "Disk full" });
  });

  it("sessionLogFailed of an automatic recording (id unknown to the UI) stops it", () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1", true);
    a.sessionLogFailed(p, { termId: "t1", logId: 9, message: "Disk full" });
    expect(p.logging).toBe(false);
  });

  it("sessionLogFailed of a stopped or replaced recording only reports it; the current one goes on", () => {
    a.openLocal(null);
    const p = tab().panes[0];
    Object.assign(p, { logging: true, logId: 3 });
    a.sessionLogFailed(p, { termId: "t1", logId: 2, message: "Couldn't write the recording file: Disk full" });
    expect(p.logging).toBe(true);
    expect(lastToast()).toMatchObject({ kind: "error", message: "Couldn't write the recording file: Disk full" });
    a.stopSessionLog(p);
    a.sessionLogFailed(p, { termId: "t1", logId: 3, message: "late" });
    expect(p.logging).toBe(false);
    expect(lastToast()?.message).toBe("late");
  });
});

describe("a recording the user started", () => {
  it("goes on in a new file when the shell opens again, until it is stopped", async () => {
    let n = 0;
    a.io.handlers.session_log_start = () => ++n;
    a.openLocal(null);
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1");
    Object.assign(p, { logging: true, logPath: "/logs/my.app.log", logId: 9, manualLog: { path: "/logs/my.app.log", plain: true } });
    a.handleTermExit({ termId: "t1", code: null, reason: "Connection reset" });
    expect(p).toMatchObject({ logging: false, exited: true, exitReason: "Connection reset" });
    a.restartPane(tab(), p);
    a.setPaneTerm(p, "t2");
    await settle();
    const [start] = a.io.of("session_log_start");
    expect(start).toMatchObject({ termId: "t2", plain: true });
    expect(start.path).toMatch(/^\/logs\/my\.app-\d{8}-\d{6}\.log$/);
    expect(p).toMatchObject({ logging: true, logPath: start.path, logId: 1 });
    expect(lastToast()?.message).toContain(start.path as string);

    a.stopSessionLog(p);
    a.restartPane(tab(), p);
    a.setPaneTerm(p, "t3");
    await settle();
    expect(a.io.of("session_log_start")).toHaveLength(1);
  });
});

describe("serial view", () => {
  it("Enter becomes the serial tab's line end wherever it comes from, and the profile keeps the choice", async () => {
    const serial = { baud: 9600, dataBits: 8, parity: "none", stopBits: 1, flowControl: "none" } as const;
    const p = prof("s1", { protocol: "serial", host: "/dev/ttyUSB0", serial });
    a.app.profiles = [p];
    a.io.handlers.profiles_list = () => [p];
    a.openLocal(null);
    const local = tab();
    void a.openProfile(p);
    const port = tab();
    a.setPaneTerm(port.panes[0], "ser");
    a.setPaneTerm(local.panes[0], "loc");
    await a.setSerialView(port, { lineEnd: "CRLF" });
    const view = { reopen: false, hex: false, echo: false, lineEnd: "CRLF" };
    expect(a.io.of("profile_save")[0].profile).toMatchObject({ id: "s1", serial: { ...serial, view } });
    a.sendInput(port.panes[0], "a\rb\r");
    a.sendInput(local.panes[0], "a\r");
    await settle();
    expect(a.io.of("term_write")).toEqual([{ termId: "ser", data: "a\r\nb\r\n" }, { termId: "loc", data: "a\r" }]);
  });
});

describe("term-exit", () => {
  it("the pane ends; recording is stopped first (before termId is cleared)", async () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1");
    p.logging = true;
    a.handleTermExit({ termId: "t1", code: 2, reason: null });
    await settle();
    expect(a.io.of("session_log_stop")).toEqual([{ termId: "t1" }]);
    expect(p).toMatchObject({ termId: null, exited: true, exitCode: 2, logging: false });
  });

  it("an unknown terminal is ignored", () => {
    a.openLocal(null);
    a.setPaneTerm(tab().panes[0], "t1");
    a.handleTermExit({ termId: "t9", code: null, reason: null });
    expect(tab().panes[0].exited).toBe(false);
  });
});

describe("quick connect", () => {
  it.each([
    ["root@example.com", "root", "example.com", 22],
    ["  admin@192.0.2.1:2222 ", "admin", "192.0.2.1", 2222],
    ["u@[::1]:2200", "u", "::1", 2200],
    ["u@[2001:db8::1]", "u", "2001:db8::1", 22],
    ["u@h:65535", "u", "h", 65535],
    ["u@h:1", "u", "h", 1],
    ["admin@corp.local@192.0.2.5", "admin@corp.local", "192.0.2.5", 22],
    ["ssh user@host -p 2222", "user", "host", 2222],
    ["ssh -p 2222 user@host", "user", "host", 2222],
    ["ssh -p2222 user@host", "user", "host", 2222],
    ["ssh user@host", "user", "host", 22],
    ["ssh user@[::1] -p 2200", "user", "::1", 2200],
    ["ssh -l user -p 2222 host", "user", "host", 2222],
    ["ssh -luser host:2200", "user", "host", 2200],
  ])("%s", async (text, username, host, port) => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    expect(a.quickConnect(text)).toBe(true);
    expect(tab()).toMatchObject({ kind: "ssh", title: `${username}@${host}`, offerSave: true, connecting: true });
    expect(tab().req).toEqual({
      host,
      port,
      username,
      auth: "agent",
      keyPath: null,
      profileId: null,
      secret: null,
      saveSecret: false,
      jumpProfileId: null,
    });
    await settle();
    expect(tab()).toMatchObject({ connecting: false, connId: "c1" });
    expect(a.app.recent).toEqual([]); // not a saved profile
  });

  it.each([
    "",
    "u@",
    "@h",
    "u@h:0",
    "u@h:65536",
    "u@h:123456",
    "u @h",
    "u@h:abc",
    "u@::1",
    "u@[::1",
    "ssh",
    "ssh user@host -p 0",
    "ssh user@host -p abc",
    "ssh -p 2222",
    "ssh -l a b@h",
    "ssh -x u@h",
    "ssh u@h -i",
    "ssh a@h b@h",
  ])(
    "invalid: %j",
    (text) => {
      expect(a.quickConnect(text)).toBe(false);
      expect(a.app.tabs).toEqual([]);
    },
  );

  it("-i uses a key file", () => {
    a.io.handlers.ssh_connect = () => new Promise(() => {});
    expect(a.quickConnect("ssh -i ~/.ssh/id_ed25519 -p 2200 root@h")).toBe(true);
    expect(tab().req).toMatchObject({ host: "h", port: 2200, username: "root", auth: "key", keyPath: "~/.ssh/id_ed25519" });
  });

  it("supports URI schemes for sftp, ftp, ftps, ftpes, and telnet", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c-sftp" });
    a.io.handlers.ftp_connect = () => "c-ftp";

    expect(a.quickConnect("sftp://deploy@prod.example:2222/var/www")).toBe(true);
    expect(tab()).toMatchObject({ kind: "sftp", title: "SFTP: deploy@prod.example", fmPaths: { remote: "/var/www" } });
    await settle();

    expect(a.quickConnect("ftps://ops@nas.example/backups")).toBe(true);
    expect(tab()).toMatchObject({
      kind: "ftp",
      title: "ops@nas.example",
      ftpReq: { host: "nas.example", port: 990, protocol: "ftps", username: "ops" },
      fmPaths: { remote: "/backups" },
    });
    await settle();

    expect(a.quickConnect("telnet://switch.local:2323")).toBe(true);
    expect(tab()).toMatchObject({ kind: "telnet", title: "switch.local:2323", telnet: { host: "switch.local", port: 2323 } });
  });

  it("IPv6 telnet, VNC and RDP titles bracket the address before a port", () => {
    a.io.handlers.vnc_connect = () => new Promise(() => {});
    a.io.handlers.rdp_connect = () => new Promise(() => {});
    expect(a.quickConnect("telnet://[::1]:2323")).toBe(true);
    expect(tab()).toMatchObject({ title: "[::1]:2323", telnet: { host: "::1", port: 2323 } });
    a.applyLaunchRequest({ kind: "telnet", host: "2001:db8::7", port: 2323, portGiven: true });
    expect(tab().title).toBe("[2001:db8::7]:2323");
    void a.openVnc({ host: "::1", port: 5901, profileId: null, secret: null, saveSecret: false });
    expect(tab().title).toBe("[::1]:5901");
    void a.openRdp({ host: "::1", port: 3390, username: "admin", profileId: null, secret: null, saveSecret: false });
    expect(tab().title).toBe("admin@[::1]:3390");
    void a.openRdp({ host: "::1", port: 3389, username: "", profileId: null, secret: null, saveSecret: false });
    expect(tab().title).toBe("::1");
  });

  it.each([
    [
      "s3://AKIDEXAMPLE@s3.example.com/my-bucket/dir",
      {
        kind: "s3",
        title: "s3.example.com/my-bucket",
        s3Req: { endpoint: "https://s3.example.com", region: "us-east-1", bucket: "my-bucket", pathStyle: false, accessKey: "AKIDEXAMPLE", profileId: null, secret: null, saveSecret: false },
        fmPaths: { remote: "/my-bucket/dir" },
      },
    ],
    ["s3://key@minio.lan:9000", { kind: "s3", title: "minio.lan", s3Req: { endpoint: "https://minio.lan:9000", bucket: null } }],
    [
      "webdavs://ann@dav.example/remote.php",
      {
        kind: "webdav",
        title: "ann@dav.example",
        webdavReq: { host: "dav.example", port: 443, tls: true, basePath: "/remote.php", username: "ann", profileId: null, secret: null, saveSecret: false },
      },
    ],
    ["webdav://ann@dav.example:8080", { kind: "webdav", title: "ann@dav.example", webdavReq: { port: 8080, tls: false, basePath: null } }],
    [
      "vnc://192.0.2.5:5901",
      { kind: "vnc", title: "192.0.2.5:5901", vncReq: { host: "192.0.2.5", port: 5901, profileId: null, secret: null, saveSecret: false, jumpProfileId: null } },
    ],
    ["vnc://192.0.2.5", { kind: "vnc", title: "192.0.2.5", vncReq: { port: 5900 } }],
    [
      "rdp://admin@192.0.2.6:3390",
      {
        kind: "rdp",
        title: "admin@192.0.2.6:3390",
        rdpReq: { host: "192.0.2.6", port: 3390, username: "admin", domain: null, profileId: null, secret: null, saveSecret: false, jumpProfileId: null },
      },
    ],
    ["rdp://admin@192.0.2.6", { kind: "rdp", title: "admin@192.0.2.6", rdpReq: { port: 3389 } }],
    ["s3://key@[::1]:9000/b", { kind: "s3", title: "::1/b", s3Req: { endpoint: "https://[::1]:9000", bucket: "b" } }],
    ["s3://key@[::1]", { kind: "s3", title: "::1", s3Req: { endpoint: "https://[::1]" } }],
    ["vnc://[::1]:5901", { kind: "vnc", title: "[::1]:5901", vncReq: { host: "::1", port: 5901 } }],
    ["vnc://[::1]", { kind: "vnc", title: "::1", vncReq: { host: "::1", port: 5900 } }],
    ["rdp://admin@[2001:db8::5]:3390", { kind: "rdp", title: "admin@[2001:db8::5]:3390", rdpReq: { host: "2001:db8::5" } }],
  ])("%s opens an unsaved tab", (text, expected) => {
    for (const cmd of ["s3_connect", "webdav_connect", "vnc_connect", "rdp_connect"]) a.io.handlers[cmd] = () => new Promise(() => {});
    expect(a.quickConnect(text)).toBe(true);
    expect(tab()).toMatchObject({ offerSave: true, connecting: true, ...expected });
  });

  it("without a user name s3, webdav, vnc, rdp, ftp and telnet open the matching saved profile, otherwise a draft", () => {
    for (const cmd of ["s3_connect", "webdav_connect", "vnc_connect", "rdp_connect", "ftp_connect"]) a.io.handlers[cmd] = () => new Promise(() => {});
    a.app.profiles = [
      prof("s3", { protocol: "s3", host: "", port: 443, s3: { endpoint: "https://S3.example.com", region: "eu-west-1", bucket: null, pathStyle: false } }),
      prof("dav", { protocol: "webdav", host: "Dav.lan", port: 80 }),
      prof("vnc", { protocol: "vnc", host: "vnc.lan", port: 5900 }),
      prof("rdp", { protocol: "rdp", host: "win.lan", port: 3389 }),
      prof("ftp", { protocol: "ftp", host: "files.lan", port: 21 }),
      prof("tel", { protocol: "telnet", host: "sw.lan", port: 23 }),
    ];
    const opens = (text: string, id: string, extra: Record<string, unknown> = {}) => {
      const n = a.app.tabs.length;
      expect(a.quickConnect(text)).toBe(true);
      expect(a.app.tabs).toHaveLength(n + 1);
      expect(tab()).toMatchObject({ title: `server-${id}`, ...extra });
    };
    opens("s3://s3.example.com/b", "s3", { kind: "s3", fmPaths: { remote: "/b" } });
    opens("webdav://dav.lan/docs", "dav", { kind: "webdav", fmPaths: { remote: "/docs" } });
    opens("vnc://vnc.lan", "vnc", { kind: "vnc" });
    opens("rdp://win.lan", "rdp", { kind: "rdp" });
    opens("ftp://files.lan/pub", "ftp", { kind: "ftp", fmPaths: { remote: "/pub" } });
    opens("telnet://sw.lan", "tel", { kind: "telnet" });
    expect(a.app.editor).toBeNull();

    const n = a.app.tabs.length;
    const draft = (text: string, d: Record<string, unknown>) => {
      a.app.editor = null; // an open form is not replaced
      expect(a.quickConnect(text)).toBe(true);
      expect(a.app.editor).toEqual({ profile: null, draft: d });
    };
    draft("s3://other.example/bkt", {
      name: "other.example",
      protocol: "s3",
      host: "other.example",
      port: 443,
      s3: { endpoint: "https://other.example", region: "us-east-1", bucket: "bkt", pathStyle: false },
    });
    draft("webdav://dav.lan:8080/docs", { name: "dav.lan", protocol: "webdav", host: "dav.lan", port: 8080, webdavPath: "/docs" });
    draft("webdavs://dav.lan", { name: "dav.lan", protocol: "webdavs", host: "dav.lan", port: 443 });
    draft("rdp://win.lan:3390", { name: "win.lan", protocol: "rdp", host: "win.lan", port: 3390 });
    draft("ftpes://files.lan", { name: "files.lan", protocol: "ftpes", host: "files.lan", port: 21 });
    expect(a.app.tabs).toHaveLength(n);
  });

  it("a WebDAV address starts below the saved session's base path", () => {
    a.io.handlers.webdav_connect = () => new Promise(() => {});
    a.app.profiles = [prof("nc", { protocol: "webdavs", host: "cloud.example.com", port: 443, username: "ann", webdavPath: "remote.php/dav/files/ann/" })];
    for (const [path, remote] of [
      ["/remote.php/dav/files/ann/Docs/a", "/Docs/a"],
      ["/remote.php/dav/files/ann", "/"],
      ["/remote.php/dav/files/annex", "/remote.php/dav/files/annex"],
      ["/Docs", "/Docs"],
    ]) {
      a.quickConnect(`webdavs://ann@cloud.example.com${path}`);
      expect(tab().fmPaths).toEqual({ remote });
    }
  });

  it("an s3:// address opens a saved session of exactly that server, never one that only looks like it", () => {
    a.io.handlers.s3_connect = () => new Promise(() => {});
    const s3 = (id: string, endpoint: string, bucket: string | null = null) =>
      prof(id, { protocol: "s3", host: "", port: 443, username: "KEY", s3: { endpoint, region: "us-east-1", bucket, pathStyle: false } });
    a.app.profiles = [
      s3("none", ""),
      s3("data", "https://data.example.com:9000"),
      s3("photos", "https://s3.example.net", "photos"),
      s3("logs", "https://s3.example.net", "logs"),
      s3("http", "http://nas.example.org"),
      s3("v6", "https://[2001:db8::5]:9000"),
    ];
    for (const [text, id] of [
      ["s3://DATA.example.com:9000/b", "data"],
      ["s3://KEY@data.example.com:9000", "data"],
      ["s3://s3.example.net/logs/2026", "logs"],
      ["s3://s3.example.net", "photos"],
      ["s3://nas.example.org:80", "http"],
      ["s3://[2001:DB8:0::5]:9000", "v6"],
    ]) {
      expect(a.quickConnect(text), text).toBe(true);
      expect(tab().s3Req?.profileId, text).toBe(id);
    }
    // Part of a saved host, another port, another bucket, and a bucket name where the server belongs
    const n = a.app.tabs.length;
    for (const [text, endpoint] of [
      ["s3://a.example.com/b", "https://a.example.com"],
      ["s3://example.com", "https://example.com"],
      ["s3://data.example.com/b", "https://data.example.com"],
      ["s3://data.example.com:9001", "https://data.example.com:9001"],
      ["s3://s3.example.net/other", "https://s3.example.net"],
      ["s3://photos/2026", "https://photos"],
    ]) {
      a.app.editor = null;
      expect(a.quickConnect(text), text).toBe(true);
      expect(a.app.editor, text).toMatchObject({ profile: null, draft: { protocol: "s3", s3: { endpoint } } });
    }
    expect(a.app.tabs).toHaveLength(n);
    // With a key typed too, a new unsaved tab asks for the secret: no saved one is used
    expect(a.quickConnect("s3://KEY@a.example.com/b")).toBe(true);
    expect(tab()).toMatchObject({ offerSave: true, s3Req: { endpoint: "https://a.example.com", profileId: null } });
  });

  it("liveSessions includes SSH, FTP/FTPS, Serial, and Telnet and disconnectSession closes each cleanly", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c-ssh" });
    a.io.handlers.ssh_disconnect = () => null;
    a.io.handlers.ftp_connect = () => "c-ftp";
    a.io.handlers.ftp_disconnect = () => null;

    await a.openProfile(prof("p-ssh", { host: "ssh.example", username: "root" }));
    await a.openProfile(prof("p-ftp", { host: "nas.example", username: "ops", protocol: "ftps", port: 990 }));
    a.openSerial("/dev/ttyUSB0", 115200);
    await a.openProfile(prof("p-tel", { host: "router.local", username: "", protocol: "telnet", port: 23 }));

    const sessions = a.liveSessions();
    expect(sessions.map((s) => s.protocol)).toEqual(["ssh", "ftps", "serial", "telnet"]);

    // Disconnect FTP marks it closed and calls ftp_disconnect
    const ftpSession = sessions.find((s) => s.protocol === "ftps")!;
    a.disconnectSession(ftpSession);
    expect(a.app.connections["c-ftp"].status).toBe("closed");
    expect(a.io.of("ftp_disconnect")).toHaveLength(1);

    // Disconnect Serial closes its tab
    const serialSession = sessions.find((s) => s.protocol === "serial")!;
    a.disconnectSession(serialSession);
    expect(a.app.tabs.some((t) => t.id === serialSession.tabId)).toBe(false);

    // Disconnect SSH calls ssh_disconnect
    const sshSession = sessions.find((s) => s.protocol === "ssh")!;
    a.disconnectSession(sshSession);
    expect(a.io.of("ssh_disconnect")).toHaveLength(1);
  });

  it("when the agent rejects, a password is asked; the tab request switches to password", async () => {
    const results: ConnectResult[] = [
      { status: "authFailed", message: "err.ssh.agentConnect", hop: "target" },
      { status: "connected", connId: "c1" },
    ];
    a.io.handlers.ssh_connect = () => results.shift();
    a.quickConnect("root@h");
    await settle();
    expect(a.prompt.current).toMatchObject({ type: "secret", kind: "password", hop: "target", error: null });
    a.answer(a.prompt.current!, { secret: "pw", save: false });
    await settle();
    expect(a.io.of("ssh_connect").map((x) => x.req as { auth: string; secret: string | null }).map((r) => [r.auth, r.secret])).toEqual([
      ["agent", null],
      ["password", "pw"],
    ]);
    expect(tab()).toMatchObject({ connId: "c1", req: { auth: "password", secret: null } });
  });

  it("an agent rejection of a saved profile doesn't fall back to password", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "authFailed", message: "err.ssh.keyRejected", hop: "target" });
    await a.openProfile(prof("p1", { auth: "agent" }), "ssh");
    expect(a.prompt.current).toBeNull();
    expect(a.io.of("ssh_connect")).toHaveLength(1);
  });

  it("if the input is a saved profile name, the profile opens", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    a.app.profiles = [prof("p1", { name: "web 1", host: "w" })];
    expect(a.quickConnect(" web 1 ")).toBe(true);
    await settle();
    expect(tab()).toMatchObject({ title: "web 1", req: { profileId: "p1" } });
  });

  it("without a user name the same server's profile opens, otherwise the draft editor", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    a.app.profiles = [prof("p1", { host: "Web.example", port: 22 })];
    expect(a.quickConnect("web.example")).toBe(true);
    await settle();
    expect(tab().req).toMatchObject({ profileId: "p1" });
    expect(a.app.editor).toBeNull();

    const n = a.app.tabs.length;
    expect(a.quickConnect("web.example:2222")).toBe(true);
    expect(a.app.tabs).toHaveLength(n);
    expect(a.app.editor).toEqual({ profile: null, draft: { name: "web.example", host: "web.example", port: 2222 } });
  });

  it("saveTabAsProfile: the draft is filled; once saved the tab and connection are linked to the profile", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    a.quickConnect("root@h:2222");
    await settle();
    const t = tab();
    a.saveTabAsProfile(t);
    expect(a.app.editor).toMatchObject({
      profile: null,
      draft: { name: "root@h", host: "h", port: 2222, username: "root", auth: "agent", keyPath: null },
    });
    const p = prof("p7", { name: "New", host: "h", port: 2222 });
    a.app.editor!.onSaved!(p);
    expect(t).toMatchObject({ offerSave: false, title: "New" });
    expect(t.req).toMatchObject({ profileId: "p7", host: "h", port: 2222, secret: null });
    expect(a.app.connections.c1).toMatchObject({ profileId: "p7", label: "New" });
    expect(a.app.recent).toEqual(["p7"]);
  });

  it("saveTabAsProfile: the dialog closes when the tab closes; another tab closing has no effect", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    a.quickConnect("root@h:2222");
    await settle();
    const t = tab();
    a.openLocal(null);
    const other = a.app.tabs.find((x) => x.id !== t.id)!;
    a.saveTabAsProfile(t);
    a.closeTab(other.id);
    expect(a.app.editor).not.toBeNull();
    a.closeTab(t.id);
    expect(a.app.editor).toBeNull();
  });

  it.each([
    ["telnet://h:2323", { protocol: "telnet", host: "h", port: 2323 }],
    ["ftp://u@h:2121", { protocol: "ftp", host: "h", port: 2121, username: "u" }],
    ["webdavs://u@h/dav", { protocol: "webdavs", host: "h", port: 443, username: "u" }],
    ["vnc://h:5901", { protocol: "vnc", host: "h", port: 5901 }],
    ["rdp://u@h", { protocol: "rdp", host: "h", port: 3389, username: "u" }],
  ])("saveTabAsProfile: %s fills the form with its own connection and links the tab", async (text, draft) => {
    for (const k of ["ftp", "webdav", "vnc", "rdp"]) a.io.handlers[`${k}_connect`] = () => ({ status: "connected", connId: "c1", width: 800, height: 600, name: "" });
    expect(a.quickConnect(text)).toBe(true);
    await settle();
    a.saveTabAsProfile(tab());
    expect(a.app.editor?.draft).toMatchObject(draft);
    const p = prof("p7", { ...draft, name: "New" } as Partial<Profile>);
    a.app.editor!.onSaved!(p);
    const t = tab();
    expect(t.title).toBe("New");
    expect((t.telnet ?? t.ftpReq ?? t.webdavReq ?? t.vncReq ?? t.rdpReq)?.profileId).toBe("p7");
  });

  it("a user name that matches a saved session opens that session", async () => {
    a.app.profiles = [prof("p1", { host: "web.example", username: "root", auth: "key", keyPath: "/k" })];
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    a.quickConnect("root@web.example");
    expect(tab().req).toMatchObject({ profileId: "p1", auth: "key", keyPath: "/k" });
    a.quickConnect("other@web.example");
    expect(tab().req).toMatchObject({ profileId: null, username: "other" });
    await settle();
  });

  it("saveTabAsProfile: no effect on a tab without a request", () => {
    a.openLocal(null);
    a.saveTabAsProfile(tab());
    expect(a.app.editor).toBeNull();
  });
});

