// connectSsh state machine: every ConnectResult status, dialogs, jump host and errors
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import type { ConnectRequest, ConnectResult, Profile, Protocol } from "./api";
import type { Tab } from "./app.svelte";
import { answering, deferred, disposeApp, loadApp, settle, type AppCtx } from "./test-utils";

let a: AppCtx;

const base = (extra: Partial<ConnectRequest> = {}): ConnectRequest => ({
  host: "h",
  port: 22,
  username: "u",
  auth: "password",
  keyPath: null,
  profileId: "p1",
  secret: null,
  saveSecret: false,
  jumpProfileId: null,
  jumpSecrets: {},
  ...extra,
});
const jump: Profile = {
  id: "j",
  name: "bastion",
  group: null,
  host: "jh",
  port: 22,
  username: "ju",
  auth: "key",
  keyPath: "/k",
  jumpProfileId: null,
  hasSecret: false,
};
const hostKey = { host: "h", port: 2222, algorithm: "ssh-ed25519", fingerprint: "SHA256:new", hop: "target" as const };
const connected: ConnectResult = { status: "connected", connId: "c1" };

/** ssh_connect and ssh_auth_respond return these results in order (Error → rejection) */
function script(connect: (ConnectResult | Error)[], respond: (ConnectResult | Error)[] = []) {
  const next = (q: (ConnectResult | Error)[]) => () => {
    const r = q.shift();
    if (!r) throw new Error("unexpected call");
    return r instanceof Error ? Promise.reject(r.message) : r;
  };
  a.io.handlers.ssh_connect = next(connect);
  a.io.handlers.ssh_auth_respond = next(respond);
}
const reqs = () => a.io.of("ssh_connect").map((x) => x.req as ConnectRequest);

/** Waits for the open dialog, checks its type and content, answers it */
async function reply(expected: Record<string, unknown>, value: unknown) {
  await settle();
  const p = a.prompt.current;
  expect(p).toMatchObject(expected);
  a.answer(p!, value);
}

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
});

describe("connected", () => {
  it("a closed FTP tab reconnects and the old close event doesn't affect the new session", async () => {
    a.io.handlers.ftp_connect = () => "ftp1";
    a.io.handlers.ftp_disconnect = () => null;
    await a.openProfile({ ...jump, protocol: "ftp", port: 21 });
    const tab = a.app.tabs[0]!;
    expect(a.tabStatus(tab)).toBe("connected");

    const closed = { connId: "ftp1", reason: "err.sftp.timeout" };
    a.handleFtpClosed(closed);
    expect(a.tabStatus(tab)).toBe("closed");
    expect(a.toasts).toHaveLength(1);

    a.io.handlers.ftp_connect = () => "ftp2";
    await a.connectFtpTab(tab);
    a.handleFtpClosed(closed);
    expect(tab.connId).toBe("ftp2");
    expect(a.tabStatus(tab)).toBe("connected");
    // The reconnect that worked took back the "connection lost" toast
    expect(a.toasts).toHaveLength(0);
  });

  it("a dropped or failed FTP connection keeps its error on the tab until it connects again", async () => {
    a.io.handlers.ftp_connect = () => "ftp1";
    await a.openProfile({ ...jump, protocol: "ftp", port: 21 });
    const tab = a.app.tabs[0]!;
    expect(tab.lastError ?? null).toBeNull();
    a.handleFtpClosed({ connId: "ftp1", reason: "err.sftp.timeout" });
    expect(tab.lastError).toBe("The remote command timed out.");

    a.io.handlers.ftp_connect = () => Promise.reject("Connection refused by 192.0.2.10");
    await a.connectFtpTab(tab);
    expect(tab.lastError).toBe("Connection refused by 192.0.2.10");

    a.io.handlers.ftp_connect = () => "ftp2";
    await a.connectFtpTab(tab);
    expect(tab.lastError).toBeNull();
  });

  it("an SFTP tab keeps the reason of a dropped SSH connection and of a failed reconnect", async () => {
    a.settings.autoReconnect = false;
    script([connected]);
    await a.openProfile(jump, "sftp");
    const tab = a.app.tabs[0]!;
    a.handleSshClosed({ connId: "c1", reason: "err.ssh.timeout" } as never);
    expect(tab.lastError).toBe("Connection timed out");
    script([new Error("Network unreachable")]);
    await a.connectTab(tab);
    expect(tab.lastError).toBe("Network unreachable");
    script([{ status: "connected", connId: "c2" }]);
    await a.connectTab(tab);
    expect(tab.lastError).toBeNull();
  });

  it("a dropped FTP connection is recorded in History and shares the connection-lost toast with SSH drops", async () => {
    a.app.vault = "unlocked";
    a.settings.autoReconnect = false;
    script([connected]);
    await a.openProfile(jump);
    a.io.handlers.ftp_connect = () => "ftp1";
    await a.openProfile({ ...jump, id: "p2", name: "files", protocol: "ftp", port: 21 });
    a.handleFtpClosed({ connId: "ftp1", reason: "err.sftp.timeout" });
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    expect(a.toasts.map((t) => t.message)).toEqual(["2 connections lost: files, bastion"]);
    await (await import("./history.svelte")).flushHistory();
    const lost = a.io.of("history_append").flatMap((x) => (x.events as { type: string }[]).filter((e) => e.type === "conn.lost"));
    expect(lost).toHaveLength(2);
  });

  it("a tab that never connected is not remembered as closed or recorded", async () => {
    a.app.vault = "unlocked";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    script([new Error("Connection refused by 192.0.2.10")]);
    await a.openProfile(jump);
    a.io.handlers.ftp_connect = () => Promise.reject("Connection refused by 192.0.2.11");
    await a.openProfile({ ...jump, id: "p2", protocol: "ftp", port: 21 });
    await settle();
    expect(a.app.tabs).toEqual([]);
    expect(a.closedTabCount()).toBe(0);
    await (await import("./history.svelte")).flushHistory();
    const types = a.io.of("history_append").flatMap((x) => (x.events as { type: string }[]).map((e) => e.type));
    expect(types).not.toContain("tab.close");
  });

  it("an FTP profile in active mode asks for it on connect and reconnect", async () => {
    a.io.handlers.ftp_connect = () => "ftp1";
    await a.openProfile({ ...jump, protocol: "ftp", port: 21, ftpActive: true, maxTransfers: 2 });
    await a.openProfile({ ...jump, id: "p2", protocol: "ftpes", port: 21 });
    const sent = a.io.of("ftp_connect").map((x) => x.req as Record<string, unknown>);
    expect(sent[0]).toMatchObject({ protocol: "ftp", profileId: "j", ftpActive: true, maxTransfers: 2 });
    expect(sent[1]).not.toHaveProperty("ftpActive");

    a.handleFtpClosed({ connId: "ftp1", reason: "err.sftp.timeout" });
    await a.connectFtpTab(a.app.tabs[0]!);
    expect(a.io.of("ftp_connect").at(-1)!.req).toMatchObject({ ftpActive: true });
  });

  it("an SSH profile sends X11 fields only when enabled (x11Display and trusted need X11 on)", async () => {
    a.settings.x11Display = "192.0.2.10:0.0";
    script([connected, connected, connected]);
    await a.openProfile({ ...jump, forwardX11Trusted: true });
    await a.openProfile({ ...jump, forwardX11: true });
    await a.openProfile({ ...jump, forwardX11: true, forwardX11Trusted: true });
    const [off, on, trusted] = reqs();
    for (const k of ["forwardX11", "forwardX11Trusted", "x11Display"]) expect(off).not.toHaveProperty(k);
    expect(on).toMatchObject({ forwardX11: true, x11Display: "192.0.2.10:0.0" });
    expect(on).not.toHaveProperty("forwardX11Trusted");
    expect(trusted).toMatchObject({ forwardX11: true, forwardX11Trusted: true });
    a.settings.x11Display = "";
  });

  it("ssh-warning shows the translated message with the connection label as an error toast", async () => {
    script([connected]);
    await a.openProfile(jump);
    a.handleSshWarning({ connId: "c1", message: "err.x11.refused" });
    a.handleSshWarning({ connId: "", message: "err.x11.refused" });
    const [labeled, bare] = a.toasts.slice(-2);
    expect(labeled).toMatchObject({ kind: "error" });
    expect(labeled!.message).toMatch(/^.+: X11 forwarding: the server refused/);
    expect(bare!.message).toMatch(/^X11 forwarding: the server refused/);
  });

  it("ssh-warning for a connection another window owns is left to that window", async () => {
    const before = a.toasts.length;
    a.handleSshWarning({ connId: "elsewhere", message: "err.x11.refused" });
    expect(a.toasts).toHaveLength(before);
  });

  it("ssh-sign for a connection another window owns gets no reply here (the owner asks)", async () => {
    a.io.handlers.ssh_sign_reply = () => null;
    await a.handleSshSign({ id: "s1", connId: "elsewhere", host: "h", fingerprint: "SHA256:k" });
    expect(a.io.of("ssh_sign_reply")).toHaveLength(0);
  });

  it("ssh-sign for an owned connection asks and replies with the answer", async () => {
    script([connected]);
    await a.openProfile(jump);
    a.io.handlers.ssh_sign_reply = () => null;
    a.app.vault = "unlocked";
    const ask = () => a.handleSshSign({ id: "s1", connId: "c1", host: "h", fingerprint: "SHA256:k" });
    expect(await answering(a, ask(), true)).toContain("SHA256:k");
    await answering(a, ask(), false);
    expect(a.io.of("ssh_sign_reply")).toEqual([{ id: "s1", allow: true }, { id: "s1", allow: false }]);
  });

  it("connect warnings: one labeled toast each, once per successful connect (noCookie is info, 15 s)", async () => {
    const warnings = ['err.x11.badDisplay|{"display":"x"}', 'err.x11.noCookie|{"display":":0"}'];
    script([{ status: "hostKeyUnknown", ...hostKey }, { ...connected, warnings }]);
    const opened = a.openProfile(jump);
    await reply({ type: "hostKeyUnknown" }, true);
    await opened;
    const warns = () => a.toasts.filter((t) => t.message.includes("X11 forwarding"));
    expect(warns().map((t) => t.kind)).toEqual(["error", "info"]);
    expect(warns().every((t) => t.message.startsWith("\u2068bastion\u2069: X11 forwarding"))).toBe(true);
    vi.advanceTimersByTime(14_900);
    expect(warns()).toHaveLength(2);
    vi.advanceTimersByTime(200);
    expect(warns()).toHaveLength(0);
  });

  it("a profile's connect warning is shown once per app session, not again on every reconnect", async () => {
    const warnings = ['err.x11.badDisplay|{"display":"x"}'];
    script([{ ...connected, warnings }]);
    await a.openProfile(jump);
    const warns = () => a.toasts.filter((t) => t.message.includes("X11 forwarding"));
    expect(warns()).toHaveLength(1);
    vi.advanceTimersByTime(15_100);
    script([{ ...connected, connId: "c2", warnings }]);
    await a.connectTab(a.app.tabs[0]!);
    expect(a.app.tabs[0]!.connId).toBe("c2");
    expect(warns()).toHaveLength(0);
  });

  it("ssh-warning xauthMissing offers an action that opens the profile editor", async () => {
    a.app.profiles = [jump];
    script([connected]);
    await a.openProfile(jump);
    a.handleSshWarning({ connId: "c1", message: "err.x11.xauthMissing" });
    const t = a.toasts.at(-1)!;
    expect(t.kind).toBe("error");
    t.action!.run();
    expect(a.app.editor?.profile?.id).toBe("j");
  });

  it("a server without TLS gets the protocol hint, not the certificate prompt", async () => {
    a.io.handlers.ftp_connect = () => Promise.reject("err.ftp.tlsUnsupported");
    await a.openProfile({ ...jump, protocol: "ftpes", port: 21 });
    expect(a.prompt.current).toBeNull();
    expect(a.io.of("ftp_connect")).toHaveLength(1);
    expect(a.toasts.at(-1)?.message).toContain("Change the session's protocol to FTP");
  });

  it("an untrusted FTPS certificate is pinned only after the fingerprint prompt; a changed one warns", async () => {
    const fp = Array(32).fill("AB").join(":");
    const old = Array(32).fill("CD").join(":");
    const untrusted = (previous: string) =>
      `err.ftp.certUntrusted|${JSON.stringify({ host: "jh", port: "990", fingerprint: fp, reason: "hostname", previous })}`;
    const results = [untrusted(""), "ftp1"];
    a.io.handlers.ftp_connect = () => {
      const r = results.shift()!;
      return r.startsWith("err.") ? Promise.reject(r) : r;
    };
    a.io.handlers.ftp_trust_cert = () => null;
    a.io.handlers.ftp_disconnect = () => null;

    const opened = a.openProfile({ ...jump, protocol: "ftps", port: 990 });
    await reply({ type: "tlsCert", info: { host: "jh", port: 990, fingerprint: fp, reason: "hostname", previous: "" } }, true);
    await opened;
    expect(a.io.of("ftp_trust_cert")).toEqual([{ host: "jh", port: 990, fingerprint: fp }]);
    const tab = a.app.tabs[0]!;
    expect(tab.connId).toBe("ftp1");
    expect(a.io.of("ftp_connect")).toHaveLength(2);

    // A different certificate later: the changed warning; cancel pins nothing and does not retry.
    results.push(untrusted(old));
    const again = a.connectFtpTab(tab);
    await reply({ type: "tlsCert", info: { fingerprint: fp, previous: old } }, false);
    await again;
    expect(a.io.of("ftp_trust_cert")).toHaveLength(1);
    expect(a.io.of("ftp_connect")).toHaveLength(3);
    expect(tab.connId).toBe("ftp1");
  });

  it.each([
    ["s3", "s3_connect", { s3: { endpoint: "https://nas:9000", region: "us-east-1", bucket: null, pathStyle: true } }],
    ["webdavs", "webdav_connect", {}],
  ] as const)("a self-signed %s server connects once its certificate is trusted", async (protocol, cmd, extra) => {
    const fingerprint = Array(32).fill("AB").join(":");
    const answers = [`err.ftp.certUntrusted|${JSON.stringify({ host: "nas", port: "9000", fingerprint, reason: "unknownCa", previous: "" })}`, "h1"];
    a.io.handlers[cmd] = () => {
      const r = answers.shift()!;
      return r === "h1" ? { status: "connected", connId: r } : Promise.reject(r);
    };
    a.io.handlers.ftp_trust_cert = () => null;
    const opened = a.openProfile({ ...jump, protocol, host: "nas", port: 9000, ...extra } as Profile);
    await reply({ type: "tlsCert", info: { host: "nas", port: 9000, fingerprint, reason: "unknownCa", previous: "" } }, true);
    await opened;
    expect(a.io.of("ftp_trust_cert")).toEqual([{ host: "nas", port: 9000, fingerprint }]);
    expect(a.app.tabs[0]!.connId).toBe("h1");
    // Renewed keys are read by a new connection: it is offered while the old one still looks alive.
    expect(a.reconnectState(a.app.tabs[0]!)).toBe("force");
  });

  it("saves the VNC certificate only after approval and retries with TLS", async () => {
    const info = { host: "vnc.example.com", port: 5900, fingerprint: Array(32).fill("AB").join(":"), reason: "unknownCa", previous: "" };
    const results = [{ status: "certUntrusted", ...info }, { status: "connected", connId: "v1", width: 800, height: 600, name: "vnc" }];
    a.io.handlers.vnc_connect = () => results.shift();
    a.io.handlers.vnc_trust_cert = () => null;
    const opened = a.openProfile({ ...jump, protocol: "vnc", vncTls: true, host: info.host, port: info.port });
    await reply({ type: "tlsCert", info }, true);
    await opened;
    expect(a.io.of("vnc_trust_cert")).toEqual([{ host: info.host, port: info.port, fingerprint: info.fingerprint }]);
    expect(a.io.of("vnc_connect")).toMatchObject([{req:{ tls: true }}, {req:{ tls: true }}]);
  });

  it("an untrusted RDP certificate is pinned only after the fingerprint prompt, then the connect is retried", async () => {
    const fp = Array(32).fill("AB").join(":");
    const old = Array(32).fill("CD").join(":");
    const untrusted = (previous: string) => ({
      status: "certUntrusted",
      host: "rdp.example.com",
      port: 3389,
      fingerprint: fp,
      reason: "unknownCa",
      previous,
    });
    const connectedRdp = { status: "connected", connId: "r1", width: 1280, height: 720, name: "rdp.example.com" };
    const results: unknown[] = [untrusted(""), connectedRdp];
    a.io.handlers.rdp_connect = () => results.shift();
    a.io.handlers.rdp_trust_cert = () => null;
    a.io.handlers.rdp_disconnect = () => null;

    const opened = a.openProfile({ ...jump, protocol: "rdp", host: "rdp.example.com", port: 3389 });
    const info = { host: "rdp.example.com", port: 3389, fingerprint: fp, reason: "unknownCa", previous: "" };
    await reply({ type: "tlsCert", info }, true);
    await opened;
    expect(a.io.of("rdp_trust_cert")).toEqual([{ host: "rdp.example.com", port: 3389, fingerprint: fp }]);
    const tab = a.app.tabs[0]!;
    expect(tab.connId).toBe("r1");
    expect(a.io.of("rdp_connect")).toHaveLength(2);

    // A changed certificate on reconnect: cancel pins nothing, does not retry and keeps the old session.
    results.push(untrusted(old));
    const again = a.connectRdpTab(tab);
    await reply({ type: "tlsCert", info: { fingerprint: fp, previous: old } }, false);
    await again;
    expect(a.io.of("rdp_trust_cert")).toHaveLength(1);
    expect(a.io.of("rdp_connect")).toHaveLength(3);
    expect(tab.connId).toBe("r1");
  });

  it("a profile edited to another server neither uses the old connection nor reconnects to the old address", async () => {
    let n = 0;
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: `c${++n}` });
    const p: Profile = { ...jump, id: "p1", host: "old.example" };
    a.app.profiles = [p];
    await a.openProfile(p);
    await a.openProfile(p, "sftp");
    expect(a.app.tabs.map((t) => t.connId)).toEqual(["c1", "c1"]);

    const edited = { ...p, host: "new.example", port: 2222 };
    a.app.profiles = [edited];
    await a.openProfile(edited, "sftp");
    expect(a.app.tabs[2].connId).toBe("c2");
    expect(a.io.of("ssh_connect").at(-1)!.req).toMatchObject({ host: "new.example", port: 2222 });

    const first = a.app.tabs[0]!;
    a.app.connections.c1.status = "closed";
    await a.connectTab(first);
    expect(a.io.of("ssh_connect").at(-1)!.req).toMatchObject({ host: "new.example", port: 2222 });
  });

  it("the toolbar's view-only choice outlives a reconnect with the profile's settings", async () => {
    a.io.handlers.rdp_connect = () => ({ status: "connected", connId: "r1", width: 1280, height: 720, name: "" });
    a.io.handlers.rdp_disconnect = () => null;
    const p: Profile = { ...jump, protocol: "rdp", host: "rdp.example.com", port: 3389 };
    a.app.profiles = [p];
    await a.openProfile(p);
    const tab = a.app.tabs[0]!;
    a.setDesktopViewOnly(tab, true);
    a.app.profiles = [{ ...p, port: 3390 }];
    await a.connectRdpTab(tab);
    expect(a.io.of("rdp_connect").at(-1)!.req).toMatchObject({ port: 3390, viewOnly: true });
  });

  it("a disconnected desktop tab stays open when its reconnect fails", async () => {
    a.io.handlers.rdp_connect = () => ({ status: "connected", connId: "r1", width: 1280, height: 720, name: "rdp.example.com" });
    await a.openProfile({ ...jump, protocol: "rdp", host: "rdp.example.com", port: 3389 });
    const tab = a.app.tabs[0]!;
    await a.disconnectDesktopTab(tab);
    a.io.handlers.rdp_connect = () => Promise.reject("host unreachable");
    await a.connectRdpTab(tab);
    expect(a.app.tabs).toContain(tab);
    expect(tab).toMatchObject({ connId: null, connecting: false, lastError: "host unreachable" });

    // Also one that never connected: it offers a retry, Wake-on-LAN and editing the profile
    await a.openProfile({ ...jump, id: "p2", protocol: "rdp", host: "rdp2.example.com", port: 3389 });
    expect(a.app.tabs).toHaveLength(2);
    expect(a.app.tabs[1]).toMatchObject({ connId: null, lastError: "host unreachable" });
  });

  it("native FreeRDP pins an untrusted certificate only after the prompt, then launches again", async () => {
    const info = { host: "rdp.example.com", port: 3389, fingerprint: Array(32).fill("AB").join(":"), reason: "unknownCa", previous: "" };
    const results: unknown[] = [{ status: "certUntrusted", ...info }, { status: "launched", binary: "/usr/bin/xfreerdp3", launchId: "l1" }];
    a.io.handlers.rdp_native_launch = () => results.shift();
    a.io.handlers.rdp_trust_cert = () => null;
    const rdp: Profile = { ...jump, id: "r", protocol: "rdp", host: info.host, port: info.port, rdpEngine: "freerdp" };

    const opened = a.openProfile(rdp);
    await reply({ type: "tlsCert", info }, true);
    await opened;
    expect(a.io.of("rdp_trust_cert")).toEqual([{ host: info.host, port: info.port, fingerprint: info.fingerprint }]);
    expect(a.io.of("rdp_native_launch")).toHaveLength(2);
    // Neither "native unavailable" nor a fallback to the embedded client
    expect(a.io.of("rdp_connect")).toHaveLength(0);
    expect(a.toasts.map((t) => t.message)).toEqual(["Opened in FreeRDP 3 (xfreerdp3)"]);

    // Rejecting the prompt pins nothing and opens nothing
    results.push({ status: "certUntrusted", ...info });
    const rejected = a.openProfile(rdp);
    await reply({ type: "tlsCert", info }, false);
    await rejected;
    expect(a.io.of("rdp_trust_cert")).toHaveLength(1);
    expect(a.io.of("rdp_native_launch")).toHaveLength(3);
    expect(a.io.of("rdp_connect")).toHaveLength(0);
    expect(a.app.tabs).toHaveLength(0);
  });

  it("native FreeRDP refused after its window opened asks for the password again; other ends show FreeRDP's reason", async () => {
    let n = 0;
    a.io.handlers.rdp_native_launch = () => ({ status: "launched", binary: "xfreerdp3", launchId: `l${++n}` });
    await a.openProfile({ ...jump, id: "r", protocol: "rdp", host: "rdp.example.com", port: 3389, rdpEngine: "freerdp" });
    a.handleNativeRdpFailed({ launchId: "l1", code: 132, detail: "LOGON_FAILURE", badPassword: true });
    await reply({ type: "secret", error: "Wrong username or password" }, { secret: "s2", save: true });
    await settle();
    expect(a.io.of("rdp_native_launch").at(-1)!.req).toMatchObject({ secret: "s2", saveSecret: true });
    a.handleNativeRdpFailed({ launchId: "l2", code: 131, detail: "ERRCONNECT_CONNECT_FAILED", badPassword: false });
    expect(a.toasts.at(-1)!.message).toMatch(/131.*ERRCONNECT_CONNECT_FAILED/);
  });

  it("a remote desktop's jump host is signed in to with the usual prompts, once, and its connection is handed over", async () => {
    const hop: Profile = { ...jump, id: "j", forwardAgent: true };
    a.app.profiles = [hop];
    const ssh: unknown[] = [{ status: "needSecret", hop: "target", kind: "password" }, { status: "connected", connId: "s1" }];
    a.io.handlers.ssh_connect = () => ssh.shift();
    a.io.handlers.ssh_disconnect = () => null;
    const vnc: unknown[] = [{ status: "needSecret" }, { status: "connected", connId: "v1", width: 800, height: 600, name: "" }];
    a.io.handlers.vnc_connect = () => vnc.shift();
    const opened = a.openProfile({ ...jump, id: "d", protocol: "vnc", host: "vnc.example.com", port: 5900, jumpProfileId: "j" });
    await reply({ type: "secret" }, { secret: "jump-pw", save: false });
    await reply({ type: "secret" }, { secret: "vnc-pw", save: false });
    await opened;
    expect(a.io.of("ssh_connect")).toHaveLength(2);
    expect(a.io.of("ssh_connect")[0]!.req).toMatchObject({ profileId: "j", forwardAgent: false, forwardX11: false });
    expect(a.io.of("vnc_connect").map((c) => (c.req as { jumpConnId: string }).jumpConnId)).toEqual(["s1", "s1"]);
    expect(a.io.of("ssh_disconnect")).toEqual([]);

    // A desktop that does not connect gives the jump host's connection back
    ssh.push({ status: "connected", connId: "s2" });
    a.io.handlers.rdp_connect = () => Promise.reject("host unreachable");
    await a.openProfile({ ...jump, id: "w", protocol: "rdp", host: "rdp.example.com", port: 3389, jumpProfileId: "j" });
    expect(a.io.of("ssh_disconnect")).toEqual([{ connId: "s2" }]);
  });

  it("RDP asks for the size on screen unless the profile has one; a sign-out is no lost connection", async () => {
    a.io.handlers.rdp_connect = () => ({ status: "connected", connId: "r1", width: 1600, height: 900, name: "" });
    a.io.handlers.rdp_disconnect = () => null;
    const p: Profile = { ...jump, protocol: "rdp", host: "rdp.example.com", port: 3389 };
    a.app.profiles = [p];
    await a.openProfile(p);
    const tab = a.app.tabs[0]!;
    a.desktopSizes.set(tab.id, () => ({ width: 3000, height: 1600, scaleFactor: 200 }));
    await a.connectRdpTab(tab);
    expect(a.io.of("rdp_connect").at(-1)!.req).toMatchObject({ width: 3000, height: 1600, scaleFactor: 200 });
    a.app.profiles = [{ ...p, rdpWidth: 1280, rdpHeight: 720 }];
    await a.connectRdpTab(tab);
    expect(a.io.of("rdp_connect").at(-1)!.req).toMatchObject({ width: 1280, height: 720 });

    a.handleDesktopClosed("rdp", { connId: "r1", reason: "err.rdp.endedSignOut" });
    expect(tab).toMatchObject({ sessionEnded: true, lastError: "Signed out of the remote session" });
    expect(a.toasts.at(-1)).toMatchObject({ kind: "info" });
    await a.connectRdpTab(tab);
    expect(tab.sessionEnded).toBe(false);
  });

  it("RDP profiles pass the FreeRDP 3 options to both engines and the monitor layout at connect", async () => {
    const advanced = {
      rdpGateway: "gw.example.com:8443",
      rdpPrinters: true,
      rdpSmartcards: true,
      rdpAdminSession: true,
      rdpStartProgram: "notepad.exe",
      rdpLoadBalanceInfo: "tsv://MS Terminal Services Plugin.1.Pool",
    };
    const sent = {
      gateway: "gw.example.com:8443",
      printers: true,
      smartcards: true,
      adminSession: true,
      startProgram: "notepad.exe",
      loadBalanceInfo: "tsv://MS Terminal Services Plugin.1.Pool",
    };
    const rdp: Profile = { ...jump, id: "r", protocol: "rdp", host: "192.0.2.30", port: 3389, rdpMultiMonitor: true, ...advanced };
    a.app.profiles = [rdp];
    a.io.handlers.desktop_list_monitors = () => [
      { index: 0, name: "A", x: -1920, y: 0, width: 1920, height: 1080, scaleFactor: 1, isPrimary: false },
      { index: 1, name: "B", x: 0, y: 0, width: 2560, height: 1440, scaleFactor: 1.5, isPrimary: true },
    ];
    a.io.handlers.rdp_connect = () => ({ status: "connected", connId: "r1", width: 4480, height: 1440, name: "rdp" });
    await a.openProfile(rdp);
    const req = a.io.of("rdp_connect")[0]!.req as Record<string, unknown>;
    expect(req).toMatchObject(sent);
    expect(req.monitors).toEqual([
      { left: -1920, top: 0, width: 1920, height: 1080, isPrimary: false, scaleFactor: 100 },
      { left: 0, top: 0, width: 2560, height: 1440, isPrimary: true, scaleFactor: 150 },
    ]);
    // Asked again at every connect, never kept in the tab's request
    expect(a.app.tabs[0]!.rdpReq).not.toHaveProperty("monitors");
    expect(a.app.tabs[0]!.rdpConnectMonitors).toBe(true);

    // A tab reconnecting in the background does not take the layout (it would not open monitor windows)
    const bg = a.app.tabs[0]!;
    a.app.activeId = "other";
    await a.connectRdpTab(bg);
    expect(a.io.of("rdp_connect").at(-1)!.req).not.toHaveProperty("monitors");
    expect(bg.rdpConnectMonitors).toBe(false);
    a.app.activeId = bg.id;

    // A single monitor sends no layout
    a.io.handlers.desktop_list_monitors = () => [{ index: 0, name: "A", x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1, isPrimary: true }];
    await a.openProfile(rdp);
    expect(a.io.of("rdp_connect")).toHaveLength(3);
    expect(a.io.of("rdp_connect")[2]!.req).not.toHaveProperty("monitors");

    a.io.handlers.rdp_native_launch = () => ({ status: "launched", binary: "/usr/bin/xfreerdp3" });
    await a.openProfile({ ...rdp, rdpEngine: "freerdp" });
    expect(a.io.of("rdp_native_launch")[0]!.req).toMatchObject(sent);
  });

  it("rdpMonitorInputs makes the first monitor primary when none is flagged", () => {
    const mon = (x: number) => ({ index: x, name: "M", x, y: 0, width: 1280, height: 1024, scaleFactor: 0, isPrimary: false });
    expect(a.rdpMonitorInputs([mon(0), mon(1280)]).map((m) => [m.isPrimary, m.scaleFactor])).toEqual([
      [true, 100],
      [false, 100],
    ]);
  });

  it("an FTP disconnect pauses the queue and Reconnect moves it to the new connection", async () => {
    a.io.handlers.ftp_connect = () => "ftp1";
    a.io.handlers.ftp_disconnect = () => null;
    a.io.handlers.ftp_transfer_pause = () => null;
    const jobs = new Map<string, ReturnType<typeof deferred<void>>>();
    a.io.handlers.ftp_upload = (x) => {
      const d = deferred<void>();
      jobs.set(x.transferId as string, d);
      return d.promise;
    };
    await a.openProfile({ ...jump, protocol: "ftp", port: 21 });
    const tab = a.app.tabs[0]!;
    const { enqueue, transfers } = await import("./transfers.svelte");
    const file = (name: string) => ({ connId: "ftp1", direction: "upload" as const, from: `/l/${name}`, to: `/r/${name}`, name, protocol: "ftp" as const });
    const running = enqueue(file("a"));
    const second = enqueue(file("b"));
    const queued = enqueue(file("c"));
    await settle();
    expect([running.status, second.status, queued.status]).toEqual(["running", "running", "queued"]);

    a.handleFtpClosed({ connId: "ftp1", reason: "err.sftp.timeout" });
    expect(queued.status).toBe("paused");
    expect(a.io.of("ftp_transfer_pause")).toEqual([{ transferId: running.id }, { transferId: second.id }]);
    jobs.get(running.id)!.reject("err.ftp.notFound");
    jobs.get(second.id)!.reject("err.ftp.notFound");
    await settle();
    expect([running.status, second.status]).toEqual(["paused", "paused"]);

    a.io.handlers.ftp_connect = () => "ftp2";
    await a.connectFtpTab(tab);
    expect(tab.connId).toBe("ftp2");
    await settle();
    // Paused by the disconnect, so they resume on the new connection (up to transferParallel at a time)
    expect(transfers.map((t) => [t.name, t.connId, t.status])).toEqual([
      ["a", "ftp2", "running"], ["b", "ftp2", "running"], ["c", "ftp2", "queued"],
    ]);
    expect(a.io.of("ftp_upload").at(-2)).toMatchObject({ connId: "ftp2", transferId: running.id, resume: true });
    expect(a.io.of("ftp_upload").at(-1)).toMatchObject({ connId: "ftp2", transferId: second.id, resume: true });
    expect(a.io.of("transfer_discard")).toEqual([]);
  });

  it("closing an FTP tab deletes a paused upload's part before disconnecting", async () => {
    a.io.handlers.ftp_connect = () => "ftp1";
    a.io.handlers.ftp_disconnect = () => null;
    a.io.handlers.ftp_transfer_pause = () => null;
    const upload = deferred<void>();
    a.io.handlers.ftp_upload = () => upload.promise;
    const discarded = deferred<void>();
    a.io.handlers.transfer_discard = () => discarded.promise;
    await a.openProfile({ ...jump, protocol: "ftp", port: 21 });
    const tab = a.app.tabs[0]!;
    const { enqueue, pauseTransfer } = await import("./transfers.svelte");
    const t = enqueue({ connId: "ftp1", direction: "upload", from: "/l/a", to: "/r/a", name: "a", protocol: "ftp" });
    await settle();
    await pauseTransfer(t.id);
    upload.reject("err.transfer.paused");
    await settle();
    expect(t.status).toBe("paused");

    a.closeTab(tab.id);
    await settle();
    expect(a.io.of("transfer_discard")).toEqual([{ transferId: t.id }]);
    expect(a.io.of("ftp_disconnect")).toEqual([]);
    discarded.resolve();
    await settle();
    expect(a.io.of("ftp_disconnect")).toEqual([{ connId: "ftp1" }]);
  });

  it("connects directly; no secret in the first request", async () => {
    script([connected]);
    expect(await a.connectSsh(base({ secret: "must-not-leak", saveSecret: true, jumpSecrets: { j: "x" } }), "web-1")).toBe("c1");
    expect(reqs()).toEqual([base()]);
    expect(a.prompt.current).toBeNull();
    expect(a.io.of("profiles_list")).toEqual([]);
  });

  it("doesn't show a session that closed before the connect response as live", async () => {
    const opening = deferred<ConnectResult>();
    a.io.handlers.ssh_connect = () => opening.promise;
    a.quickConnect("u@h");
    await settle();
    expect(reqs()).toHaveLength(1);

    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    opening.resolve(connected);
    await settle();

    expect(a.app.connections.c1).toBeUndefined();
    expect(a.app.tabs.some((tab) => tab.connId === "c1")).toBe(false);
  });
});

describe("host key", () => {
  it("an unknown key is saved once trusted and the connection retried", async () => {
    script([{ status: "hostKeyUnknown", ...hostKey }, connected]);
    const p = a.connectSsh(base(), "web-1");
    await reply({ type: "hostKeyUnknown", info: { status: "hostKeyUnknown", ...hostKey } }, true);
    expect(await p).toBe("c1");
    expect(a.io.of("ssh_trust_host_key")).toEqual([{ host: "h", port: 2222, fingerprint: "SHA256:new", replace: false, once: false }]);
    expect(reqs()).toHaveLength(2);
  });

  it('"once" trusts an unknown key for this session; the prompt names the hop', async () => {
    script([{ status: "hostKeyUnknown", ...hostKey }, connected]);
    const p = a.connectSsh(base(), "web-1");
    await reply({ type: "hostKeyUnknown", hop: "target", target: "web-1", viaJump: false }, "once");
    expect(await p).toBe("c1");
    expect(a.io.of("ssh_trust_host_key")).toEqual([{ host: "h", port: 2222, fingerprint: "SHA256:new", replace: false, once: true }]);
  });

  it("a changed key is shown with the previous fingerprint; replaced once confirmed", async () => {
    script([{ status: "hostKeyChanged", previousFingerprint: "SHA256:old", ...hostKey }, connected]);
    const p = a.connectSsh(base(), "web-1");
    await reply({ type: "hostKeyChanged", previous: "SHA256:old", info: { fingerprint: "SHA256:new" } }, true);
    expect(await p).toBe("c1");
    expect(a.io.of("ssh_trust_host_key")).toEqual([{ host: "h", port: 2222, fingerprint: "SHA256:new", replace: true, once: false }]);
  });

  it.each([
    ["hostKeyUnknown", false],
    ["hostKeyUnknown", null],
    ["hostKeyChanged", false],
    ["hostKeyChanged", null],
  ] as const)("when %s is declined (%s) it doesn't connect, the key isn't saved", async (status, value) => {
    script([{ status, previousFingerprint: "SHA256:old", ...hostKey } as ConnectResult]);
    const p = a.connectSsh(base(), "web-1");
    await reply({ type: status }, value);
    expect(await p).toBeNull();
    expect(a.io.of("ssh_trust_host_key")).toEqual([]);
    expect(reqs()).toHaveLength(1);
  });

  it("reports if the key can't be saved", async () => {
    script([{ status: "hostKeyUnknown", ...hostKey }]);
    a.io.handlers.ssh_trust_host_key = () => Promise.reject("vault locked");
    const p = a.connectSsh(base(), "web-1");
    await reply({ type: "hostKeyUnknown" }, true);
    expect(await p).toBeNull();
    expect(a.toasts.at(-1)).toMatchObject({ kind: "error", message: "web-1: vault locked" });
  });
});

describe("needSecret / authFailed", () => {
  it("asks for the password; if save is chosen saveSecret is sent and profiles refresh", async () => {
    script([{ status: "needSecret", kind: "password", hop: "target" }, connected]);
    const p = a.connectSsh(base(), "web-1");
    await reply({ type: "secret", kind: "password", hop: "target", target: "web-1", error: null, canSave: true }, { secret: "pw", save: true });
    expect(await p).toBe("c1");
    expect(reqs()[1]).toEqual(base({ secret: "pw", saveSecret: true }));
    await settle();
    expect(a.io.of("profiles_list")).toHaveLength(1);
  });

  it("profiles don't refresh if save is off", async () => {
    script([{ status: "needSecret", kind: "password", hop: "target" }, connected]);
    const p = a.connectSsh(base(), "web-1");
    await reply({ type: "secret" }, { secret: "pw", save: false });
    await p;
    expect(reqs()[1]).toEqual(base({ secret: "pw", saveSecret: false }));
    await settle();
    expect(a.io.of("profiles_list")).toEqual([]);
  });

  it("no save offer for a quick connection (no profile)", async () => {
    script([{ status: "needSecret", kind: "password", hop: "target" }]);
    const p = a.connectSsh(base({ profileId: null }), "u@h");
    await reply({ type: "secret", canSave: false }, null);
    expect(await p).toBeNull();
  });

  it("the key passphrase type comes from the server", async () => {
    script([{ status: "needSecret", kind: "passphrase", hop: "target" }]);
    const p = a.connectSsh(base(), "web-1");
    await reply({ type: "secret", kind: "passphrase" }, null);
    expect(await p).toBeNull();
  });

  it("wrong password: asked again with the error text, retried with the new password", async () => {
    script([
      { status: "needSecret", kind: "password", hop: "target" },
      { status: "authFailed", message: "Wrong password", hop: "target" },
      connected,
    ]);
    const p = a.connectSsh(base(), "web-1");
    await reply({ type: "secret", error: null }, { secret: "a", save: true });
    await reply({ type: "secret", kind: "password", error: "Wrong password" }, { secret: "b", save: false });
    expect(await p).toBe("c1");
    expect(reqs().map((r) => [r.secret, r.saveSecret])).toEqual([[null, false], ["a", true], ["b", false]]);
  });

  it("a key the server rejects is reported, with a way to the profile; only a wrong passphrase is asked again", async () => {
    a.app.profiles = [{ ...jump, id: "p1", auth: "key" }];
    script([{ status: "authFailed", message: "Key rejected", hop: "target" }]);
    expect(await a.connectSsh(base({ auth: "key", keyPath: "/k", profileId: "p1" }), "web-1")).toBeNull();
    expect(a.prompt.current).toBeNull();
    expect(a.toasts.at(-1)).toMatchObject({ kind: "error", message: "web-1: Key rejected", action: { label: "Edit session" } });

    script([{ status: "authFailed", message: "err.ssh.badPassphrase", hop: "target" }]);
    const p = a.connectSsh(base({ auth: "key", keyPath: "/k" }), "web-1");
    await reply({ type: "secret", kind: "passphrase" }, null);
    expect(await p).toBeNull();
  });

  it("in a chain, the one-time code is asked for the jump host that wants it", async () => {
    const outer = { ...jump, id: "outer", username: "ou", host: "oh", hasTotp: true };
    a.app.profiles = [{ ...jump, jumpProfileId: "outer" }, outer];
    script([{ status: "needInteractive", pendingId: "x", hop: "jump", jumpId: "outer", name: "", instructions: "", prompts: [{ text: "Code:", echo: false }] }]);
    const p = a.connectSsh(base({ jumpProfileId: "j" }), "web-1");
    await reply({ type: "interactive", target: "ou@oh", totpProfileId: "outer" }, null);
    expect(await p).toBeNull();
  });

  it("rejected with the agent: no password to ask, reported", async () => {
    script([{ status: "authFailed", message: "No agent key", hop: "target" }]);
    expect(await a.connectSsh(base({ auth: "agent" }), "web-1")).toBeNull();
    expect(a.prompt.current).toBeNull();
    expect(a.toasts.at(-1)).toMatchObject({ kind: "error", message: "web-1: No agent key" });
  });

  it("proxy password: asked with the proxy label, kept for the following attempts; a rejection asks again", async () => {
    const proxy = { kind: "http" as const, host: "proxy.example", port: 8080, username: "alice" };
    script([
      { status: "needSecret", kind: "proxyPassword", hop: "target" },
      { status: "authFailed", message: "err.ssh.proxyAuth", hop: "target" },
      { status: "needSecret", kind: "password", hop: "target" },
      connected,
    ]);
    const p = a.connectSsh(base({ proxy }), "web-1");
    const ask = { type: "secret", kind: "proxyPassword", hop: "target", target: "alice@proxy.example:8080", canSave: true };
    await reply({ ...ask, error: null }, { secret: "bad", save: false });
    await reply({ ...ask, error: "The proxy rejected the username or password" }, { secret: "good", save: true });
    await reply({ type: "secret", kind: "password", error: null }, { secret: "pw", save: false });
    expect(await p).toBe("c1");
    expect(reqs().map((r) => [r.proxySecret, r.saveProxySecret, r.secret])).toEqual([
      [undefined, undefined, null],
      ["bad", false, null],
      ["good", true, null],
      ["good", true, "pw"],
    ]);
    await settle();
    expect(a.io.of("profiles_list")).toHaveLength(1);
  });

  it("a jump host's proxy password is labelled with its proxy and can't be saved here", async () => {
    a.app.profiles = [{ ...jump, proxy: { kind: "socks5", host: "2001:db8::1", port: 1080, username: "bob" } }];
    script([{ status: "needSecret", kind: "proxyPassword", hop: "jump", jumpId: "j" }]);
    const p = a.connectSsh(base({ jumpProfileId: "j" }), "web-1");
    await reply({ type: "secret", kind: "proxyPassword", hop: "jump", target: "bob@[2001:db8::1]:1080", canSave: false }, null);
    expect(await p).toBeNull();
  });

  it("cancelling the password dialog gives null", async () => {
    script([{ status: "authFailed", message: "x", hop: "target" }]);
    const p = a.connectSsh(base(), "web-1");
    await reply({ type: "secret" }, null);
    expect(await p).toBeNull();
    expect(reqs()).toHaveLength(1);
  });
});

describe("needInteractive (2FA)", () => {
  const ask = (pendingId: string, hop: "jump" | "target" = "target"): ConnectResult => ({
    status: "needInteractive",
    pendingId,
    hop,
    name: "Verification",
    instructions: "Enter the code",
    prompts: [{ text: "Code:", echo: false }],
  });

  it("multi-round: each answer goes via ssh_auth_respond, no new ssh_connect opens", async () => {
    script([ask("pd1")], [ask("pd2"), connected]);
    const p = a.connectSsh(base(), "web-1");
    await reply(
      { type: "interactive", hop: "target", target: "web-1", name: "Verification", instructions: "Enter the code", prompts: [{ text: "Code:", echo: false }] },
      ["123456"],
    );
    await reply({ type: "interactive" }, ["123456"]);
    expect(await p).toBe("c1");
    expect(a.io.of("ssh_auth_respond")).toEqual([
      { pendingId: "pd1", responses: ["123456"] },
      { pendingId: "pd2", responses: ["123456"] },
    ]);
    expect(reqs()).toHaveLength(1);
  });

  it("cancel: ssh_auth_cancel is sent", async () => {
    script([ask("pd1")]);
    const p = a.connectSsh(base(), "web-1");
    await reply({ type: "interactive" }, null);
    expect(await p).toBeNull();
    await settle();
    expect(a.io.of("ssh_auth_cancel")).toEqual([{ pendingId: "pd1" }]);
  });

  it("cancels a verification request arriving late for a closed tab", async () => {
    const opening = deferred<ConnectResult>();
    a.io.handlers.ssh_connect = () => opening.promise;
    a.quickConnect("u@h");
    await settle();
    const tab = a.app.tabs.at(-1)!;
    a.closeTab(tab.id);

    opening.resolve(ask("pd1"));
    await settle();

    expect(a.prompt.current).toBeNull();
    expect(a.io.of("ssh_auth_cancel")).toEqual([{ pendingId: "pd1" }]);
  });

  it("silent even if the cancel request fails", async () => {
    script([ask("pd1")]);
    a.io.handlers.ssh_auth_cancel = () => Promise.reject("expired");
    const p = a.connectSsh(base(), "web-1");
    await reply({ type: "interactive" }, null);
    const n = a.toasts.length;
    expect(await p).toBeNull();
    await settle();
    expect(a.toasts.length).toBe(n);
  });

  it("rejected after 2FA: no password asked for a key login", async () => {
    script([ask("pd1")], [{ status: "authFailed", message: "Wrong code", hop: "target" }]);
    const p = a.connectSsh(base({ auth: "key", keyPath: "/k" }), "web-1");
    await reply({ type: "interactive" }, ["000000"]);
    expect(await p).toBeNull();
    expect(a.toasts.at(-1)).toMatchObject({ kind: "error", message: "web-1: Wrong code" });
  });

  it("rejected after 2FA: for a password login the password is asked with the error text", async () => {
    script([ask("pd1"), connected], [{ status: "authFailed", message: "Wrong code", hop: "target" }]);
    const p = a.connectSsh(base(), "web-1");
    await reply({ type: "interactive" }, ["000000"]);
    await reply({ type: "secret", kind: "password", error: "Wrong code" }, { secret: "pw", save: false });
    expect(await p).toBe("c1");
    expect(reqs()[1].secret).toBe("pw");
  });

  it("reported if the answer can't be sent", async () => {
    script([ask("pd1")], [new Error("session not found")]);
    const p = a.connectSsh(base(), "web-1");
    await reply({ type: "interactive" }, ["1"]);
    expect(await p).toBeNull();
    expect(a.toasts.at(-1)).toMatchObject({ message: "web-1: session not found" });
  });

  it("the jump host's 2FA is asked with the jump label", async () => {
    a.app.profiles = [jump];
    script([ask("pd1", "jump")], [connected]);
    const p = a.connectSsh(base({ jumpProfileId: "j" }), "web-1");
    await reply({ type: "interactive", hop: "jump", target: "ju@jh" }, ["1"]);
    expect(await p).toBe("c1");
  });
});

describe("jump host", () => {
  it("jump first, then target is asked; the jump password is resent on each attempt", async () => {
    a.app.profiles = [jump];
    script([
      { status: "needSecret", kind: "passphrase", hop: "jump" },
      { status: "needSecret", kind: "password", hop: "target" },
      connected,
    ]);
    const p = a.connectSsh(base({ jumpProfileId: "j" }), "web-1");
    // the contract has no field to save the jump password: save is ignored
    await reply({ type: "secret", kind: "passphrase", hop: "jump", target: "ju@jh", canSave: false }, { secret: "jp", save: true });
    await reply({ type: "secret", kind: "password", hop: "target", target: "web-1", canSave: true }, { secret: "tp", save: false });
    expect(await p).toBe("c1");
    expect(reqs().map((r) => [r.jumpSecrets?.j ?? null, r.secret, r.saveSecret])).toEqual([
      [null, null, false],
      ["jp", null, false],
      ["jp", "tp", false],
    ]);
    await settle();
    expect(a.io.of("profiles_list")).toEqual([]);
  });

  it("multi-hop: each jump host that asks gets its own password, labelled with its own profile", async () => {
    const inner: Profile = { ...jump, id: "j2", host: "jh2", auth: "password" };
    a.app.profiles = [jump, inner];
    script([
      { status: "needSecret", kind: "passphrase", hop: "jump", jumpId: "j" },
      { status: "needSecret", kind: "password", hop: "jump", jumpId: "j2" },
      connected,
    ]);
    const p = a.connectSsh(base({ jumpProfileId: "j2" }), "web-1");
    await reply({ type: "secret", kind: "passphrase", hop: "jump", target: "ju@jh" }, { secret: "outer", save: false });
    await reply({ type: "secret", kind: "password", hop: "jump", target: "ju@jh2" }, { secret: "inner", save: false });
    expect(await p).toBe("c1");
    expect(reqs().map((r) => r.jumpSecrets)).toEqual([{}, { j: "outer" }, { j: "outer", j2: "inner" }]);
  });

  it("the jump host rejection type comes from the jump profile's auth method", async () => {
    a.app.profiles = [jump];
    script([{ status: "authFailed", message: "err.ssh.badPassphrase", hop: "jump" }]);
    const p = a.connectSsh(base({ jumpProfileId: "j" }), "web-1");
    await reply({ type: "secret", kind: "passphrase", hop: "jump" }, null);
    expect(await p).toBeNull();
  });

  it("a rejection on a jump host using the agent is reported", async () => {
    a.app.profiles = [{ ...jump, auth: "agent" }];
    script([{ status: "authFailed", message: "No agent", hop: "jump" }]);
    expect(await a.connectSsh(base({ jumpProfileId: "j", auth: "agent" }), "web-1")).toBeNull();
    expect(a.toasts.at(-1)?.message).toBe("ju@jh: No agent");
  });

  it("if the jump profile was deleted, the generic label and password type are used", async () => {
    script([{ status: "needSecret", kind: "password", hop: "jump" }]);
    const p = a.connectSsh(base({ jumpProfileId: "deleted" }), "web-1");
    await reply({ type: "secret", kind: "password", hop: "jump", target: "jump host" }, null);
    expect(await p).toBeNull();
  });
});

describe("errors and dialog answers", () => {
  it("an ssh_connect error is reported with the target name", async () => {
    script([new Error("Connection refused")]);
    expect(await a.connectSsh(base(), "web-1")).toBeNull();
    expect(a.toasts.at(-1)).toMatchObject({ kind: "error", message: "web-1: Connection refused" });
  });

  it("answer only answers the dialog still open (a late close doesn't cancel the new one)", async () => {
    script([
      { status: "needSecret", kind: "password", hop: "target" },
      { status: "authFailed", message: "wrong", hop: "target" },
      connected,
    ]);
    const p = a.connectSsh(base(), "web-1");
    await settle();
    const first = a.prompt.current!;
    a.answer(first, { secret: "a", save: false });
    await settle();
    const second = a.prompt.current!;
    expect(second).not.toBe(first);
    a.answer(first, null); // the old dialog's close event
    expect(a.prompt.current).toBe(second);
    a.answer(second, { secret: "b", save: false });
    expect(await p).toBe("c1");
    expect(a.prompt.current).toBeNull();
  });

  it("a rejected password is asked again with its save choice", async () => {
    script([
      { status: "needSecret", kind: "password", hop: "target" },
      { status: "authFailed", message: "wrong", hop: "target" },
      connected,
    ]);
    const p = a.connectSsh(base(), "web-1");
    await reply({ type: "secret", save: false }, { secret: "a", save: true });
    await reply({ type: "secret", error: "wrong", save: true }, { secret: "b", save: true });
    await p;
    expect(reqs()[2]).toMatchObject({ secret: "b", saveSecret: true });
  });

  it("a lock takes the questions away but the waiting tabs stay with the reason, without secrets, and reconnect", async () => {
    a.app.vault = "unlocked";
    a.io.handlers.ssh_connect = () => ({ status: "needSecret", kind: "password", hop: "target" });
    a.io.handlers.s3_connect = (args) =>
      (args.req as { secret: string | null }).secret ? { status: "authFailed", message: "Access denied" } : { status: "needSecret" };
    const s3: Profile = { ...jump, id: "s", name: "files", protocol: "s3", host: "192.0.2.10", port: 443 };
    void a.openProfile(s3);
    await reply({ type: "secret", target: "files" }, { secret: "typed-secret", save: true });
    void a.openProfile({ ...jump, auth: "password" });
    await settle();
    expect(a.app.tabs).toHaveLength(2);

    a.vaultLocked();
    await settle();
    expect(a.prompt.current).toBeNull();
    expect(a.app.tabs.map((t) => [t.title, t.connecting, t.lastError])).toEqual([
      ["files", false, "The vault was locked before the connection was ready"],
      ["bastion", false, "The vault was locked before the connection was ready"],
    ]);
    expect(JSON.stringify(a.app.tabs)).not.toContain("typed-secret");

    a.app.vault = "unlocked";
    script([connected]);
    await a.connectTab(a.app.tabs[1]!);
    expect(a.app.tabs[1]).toMatchObject({ connId: "c1", lastError: null });
    // Cancelling the question still closes a tab that never connected
    void a.connectS3Tab(a.app.tabs[0]!);
    await reply({ type: "secret", target: "files", save: false }, null);
    await settle();
    expect(a.app.tabs.map((t) => t.title)).toEqual(["bastion"]);
  });

  it("concurrent SSH prompts are queued FIFO; the second shows once the first is answered", async () => {
    let n = 0;
    a.io.handlers.ssh_connect = (args) => {
      const req = args.req as { secret: string | null; host: string };
      if (!req.secret) return { status: "needSecret", kind: "password", hop: "target" };
      return { status: "connected", connId: `c${++n}-${req.host}` };
    };
    const p1 = a.connectSsh(base({ host: "h1" }), "app-1");
    const p2 = a.connectSsh(base({ host: "h2" }), "app-2");
    await settle();
    expect(a.prompt.current).toMatchObject({ type: "secret", target: "app-1" });
    a.answer(a.prompt.current!, { secret: "pw1", save: false });
    await settle();
    expect(await p1).toBe("c1-h1");
    expect(a.prompt.current).toMatchObject({ type: "secret", target: "app-2" });
    a.answer(a.prompt.current!, { secret: "pw2", save: false });
    expect(await p2).toBe("c2-h2");
    expect(a.prompt.current).toBeNull();
  });
});

describe("own-connection tabs (S3, WebDAV, VNC, RDP)", () => {
  type OwnKind = "s3" | "webdav" | "vnc" | "rdp";
  const screen = { width: 1024, height: 768, name: "desk" };
  const kinds: { kind: OwnKind; protocol: Protocol; port: number; hostField: string; ok: (connId: string) => unknown }[] = [
    { kind: "s3", protocol: "s3", port: 443, hostField: "endpoint", ok: (connId) => ({ status: "connected", connId }) },
    { kind: "webdav", protocol: "webdavs", port: 443, hostField: "host", ok: (connId) => ({ status: "connected", connId }) },
    { kind: "vnc", protocol: "vnc", port: 5900, hostField: "host", ok: (connId) => ({ status: "connected", connId, ...screen }) },
    { kind: "rdp", protocol: "rdp", port: 3389, hostField: "host", ok: (connId) => ({ status: "connected", connId, ...screen }) },
  ];
  const profile = (protocol: Protocol, port: number, extra: Partial<Profile> = {}): Profile => ({
    ...jump,
    host: "192.0.2.10",
    protocol,
    port,
    ...extra,
  });
  const reqOf = (t: Tab) => (t.s3Req ?? t.webdavReq ?? t.vncReq ?? t.rdpReq) as unknown as Record<string, unknown>;
  const sent = (kind: OwnKind) => a.io.of(`${kind}_connect`).map((x) => x.req as Record<string, unknown>);

  /** <kind>_connect returns these results in order (Error → rejection); <kind>_disconnect succeeds */
  function serve(kind: OwnKind, results: unknown[]) {
    a.io.handlers[`${kind}_connect`] = () => {
      const r = results.shift();
      if (r === undefined) throw new Error("unexpected call");
      return r instanceof Error ? Promise.reject(r.message) : r;
    };
    a.io.handlers[`${kind}_disconnect`] = () => null;
  }

  it.each(kinds)("$kind: asks for the password, shows the auth error, retries and keeps no secret", async ({ kind, protocol, port, ok }) => {
    serve(kind, [{ status: "needSecret" }, { status: "authFailed", message: "Access denied" }, ok("x1")]);
    const opened = a.openProfile(profile(protocol, port));
    await reply({ type: "secret", kind: "password", hop: "target", target: "bastion", error: null, canSave: true }, { secret: "a", save: false });
    await reply({ type: "secret", error: "Access denied" }, { secret: "b", save: true });
    await opened;
    expect(sent(kind).map((r) => [r.secret, r.saveSecret])).toEqual([[null, false], ["a", false], ["b", true]]);
    const tab = a.app.tabs[0]!;
    expect(a.tabStatus(tab)).toBe("connected");
    expect(tab).toMatchObject({ connId: "x1", lastError: null });
    expect(reqOf(tab)).toMatchObject({ profileId: "j", secret: null, saveSecret: false });
    expect(a.app.connections.x1).toEqual({ label: "bastion", profileId: "j", status: "connected", address: expect.any(String) });
    if (kind === "vnc" || kind === "rdp") expect(tab.vncMeta).toEqual({ ...screen, viewOnly: undefined });
    await settle();
    expect(a.io.of("profiles_list")).toHaveLength(1);
  });

  it.each(kinds)("$kind: cancelling the password prompt drops a tab that never connected", async ({ kind, protocol, port }) => {
    serve(kind, [{ status: "needSecret" }]);
    const opened = a.openProfile(profile(protocol, port));
    await reply({ type: "secret" }, null);
    await opened;
    expect(a.app.tabs).toEqual([]);
    expect(a.closedTabCount()).toBe(0);
    expect(a.toasts).toEqual([]);
  });

  it.each(kinds)("$kind: a connect error is a toast; a failed reconnect keeps the tab with its error", async ({ kind, protocol, port, ok }) => {
    serve(kind, [new Error("Connection refused by 192.0.2.10")]);
    await a.openProfile(profile(protocol, port));
    // A desktop tab stays: its screen offers a retry and Wake-on-LAN
    const desktop = kind === "vnc" || kind === "rdp";
    expect(a.app.tabs.map((t) => t.lastError)).toEqual(desktop ? ["Connection refused by 192.0.2.10"] : []);
    expect(a.toasts.at(-1)).toMatchObject({ kind: "error", message: "bastion: Connection refused by 192.0.2.10" });
    for (const t of [...a.app.tabs]) a.closeTab(t.id);

    serve(kind, [ok("x1"), new Error("Network unreachable")]);
    await a.openProfile(profile(protocol, port));
    const tab = a.app.tabs[0]!;
    a.app.connections.x1.status = "closed";
    a.reconnectTab(tab);
    await settle();
    expect(tab).toMatchObject({ connId: "x1", lastError: "Network unreachable", connecting: false });
    expect(a.tabStatus(tab)).toBe("closed");
  });

  it.each(kinds)("$kind: closing a connected tab disconnects and forgets its connection", async ({ kind, protocol, port, ok }) => {
    serve(kind, [ok("x1")]);
    await a.openProfile(profile(protocol, port));
    a.closeTab(a.app.tabs[0]!.id);
    await settle();
    expect(a.app.connections.x1).toBeUndefined();
    expect(a.io.of(`${kind}_disconnect`)).toEqual([{ connId: "x1" }]);
    expect(a.closedTabCount()).toBe(1);
  });

  it.each(kinds)("$kind: a tab closed while connecting disconnects the late connection", async ({ kind, protocol, port, ok }) => {
    const d = deferred<unknown>();
    a.io.handlers[`${kind}_connect`] = () => d.promise;
    a.io.handlers[`${kind}_disconnect`] = () => null;
    const opened = a.openProfile(profile(protocol, port));
    await settle();
    const tab = a.app.tabs[0]!;
    expect(a.tabStatus(tab)).toBe("connecting");
    a.closeTab(tab.id);
    expect(a.io.of(`${kind}_disconnect`)).toEqual([]);
    d.resolve(ok("x1"));
    await opened;
    await settle();
    expect(a.io.of(`${kind}_disconnect`)).toEqual([{ connId: "x1" }]);
    expect(a.app.connections.x1).toBeUndefined();
  });

  it.each(kinds)("$kind: listed as a live session (not an SSH connection), disconnected from the drawer and reconnected", async ({ kind, protocol, port, ok }) => {
    serve(kind, [ok("x1"), ok("x2")]);
    a.app.connections.c1 = { label: "web", profileId: null, status: "connected" };
    await a.openProfile(profile(protocol, port));
    const tab = a.app.tabs[0]!;
    expect(a.liveConnections()).toEqual([{ connId: "c1", label: "web" }]);
    const sessions = a.liveSessions();
    expect(sessions).toEqual([
      { id: "c1", protocol: "ssh", label: "web", connId: "c1" },
      { id: "x1", protocol, label: "bastion", connId: "x1", tabId: tab.id },
    ]);

    a.io.handlers[`${kind}_disconnect`] = () => Promise.reject("already gone");
    a.disconnectSession(sessions[1]!);
    await settle();
    expect(a.io.of(`${kind}_disconnect`)).toEqual([{ connId: "x1" }]);
    expect(a.toasts.at(-1)).toMatchObject({ kind: "error", message: "already gone" });
    expect(a.app.tabs).toHaveLength(1);
    expect(a.tabStatus(tab)).toBe("closed");
    expect(a.liveSessions().map((s) => s.id)).toEqual(["c1"]);
    expect(a.reconnectState(tab)).toBe("reconnect");
    const { enqueue } = await import("./transfers.svelte");
    const held = enqueue({ connId: "x1", direction: "upload", from: "/l/a", to: "/r/a", name: "a" }, undefined, true);

    a.reconnectTab(tab);
    await settle();
    expect(tab.connId).toBe("x2");
    expect(a.tabStatus(tab)).toBe("connected");
    expect(a.app.connections.x1).toBeUndefined();
    expect(a.io.of(`${kind}_disconnect`)).toEqual([{ connId: "x1" }, { connId: "x1" }]);
    // Only file connections move their transfers to the new connection
    expect(held.connId).toBe(kind === "vnc" || kind === "rdp" ? "x1" : "x2");
  });

  it.each(kinds)("$kind: reopening uses the saved profile if it still exists, else the closed request without secrets", async ({ kind, protocol, port, hostField, ok }) => {
    serve(kind, [ok("x1"), ok("x2"), ok("x3")]);
    const p = profile(protocol, port);
    a.app.profiles = [p];
    await a.openProfile(p);
    a.closeTab(a.app.tabs[0]!.id);

    a.app.profiles = [{ ...p, host: "192.0.2.20" }];
    a.reopenClosedTab();
    await settle();
    const viaProfile = a.app.tabs[0]!;
    expect(viaProfile).toMatchObject({ kind, title: "bastion", connId: "x2" });
    expect(sent(kind)[1]).toMatchObject({ [hostField]: "192.0.2.20", profileId: "j", secret: null });

    a.closeTab(viaProfile.id);
    a.app.profiles = [];
    a.reopenClosedTab();
    await settle();
    expect(a.app.tabs[0]).toMatchObject({ kind, title: "bastion", connId: "x3" });
    expect(sent(kind)[2]).toEqual({ ...sent(kind)[1] });
    expect(a.closedTabCount()).toBe(0);
  });
});

describe("remote desktop close events", () => {
  const desk = { status: "connected", width: 800, height: 600, name: "desk" };

  it.each(["vnc", "rdp"] as const)("%s stays closed when it closes before the connect result arrives", async kind => {
    a.io.handlers[kind + "_connect"] = () => {
      a.handleDesktopClosed(kind, { connId: "erken", reason: "err.sftp.timeout" });
      return { ...desk, connId: "erken" };
    };
    await a.openProfile({ ...jump, protocol: kind, port: kind === "vnc" ? 5900 : 3389 });
    expect(a.tabStatus(a.app.tabs[0]!)).toBe("closed");
    expect(a.app.tabs[0]!.lastError).toBe("The remote command timed out.");
  });

  it.each(["vnc", "rdp"] as const)("%s: only its own tabs close; a reason is shown, a clean close and stale events are not", async (kind) => {
    const results = [{ ...desk, connId: "x1" }, { ...desk, connId: "x2" }];
    a.io.handlers[`${kind}_connect`] = () => results.shift();
    a.io.handlers[`${kind}_disconnect`] = () => null;
    await a.openProfile({ ...jump, protocol: kind, port: kind === "vnc" ? 5900 : 3389 });
    const tab = a.app.tabs[0]!;
    const notified = vi.spyOn(await import("./notify"), "notifyDisconnect").mockImplementation(() => {});
    const own = (e: { connId: string; reason: string | null }) => a.handleDesktopClosed(kind, e);
    const other = (e: { connId: string; reason: string | null }) => a.handleDesktopClosed(kind === "vnc" ? "rdp" : "vnc", e);

    other({ connId: "x1", reason: "err.sftp.timeout" });
    expect(a.tabStatus(tab)).toBe("connected");

    own({ connId: "x1", reason: "err.sftp.timeout" });
    expect(a.tabStatus(tab)).toBe("closed");
    expect(tab.lastError).toBe("The remote command timed out.");
    expect(a.toasts.map((t) => t.message)).toEqual(["bastion: The remote command timed out."]);
    // Like SSH and FTP drops: an OS notification (burst-aggregated in notify.ts)
    expect(notified.mock.calls).toEqual([["bastion", "bastion: The remote command timed out."]]);

    a.reconnectTab(tab);
    await settle();
    expect(tab.connId).toBe("x2");
    // The reconnect that worked took back the error toast
    expect(a.toasts).toEqual([]);
    own({ connId: "x1", reason: "err.sftp.timeout" });
    expect(a.tabStatus(tab)).toBe("connected");

    own({ connId: "x2", reason: null });
    expect(a.tabStatus(tab)).toBe("closed");
    expect(tab.lastError).toBeNull();
    expect(a.toasts).toEqual([]);
    expect(notified).toHaveBeenCalledOnce();
  });
});

describe("linked identities and group defaults", () => {
  const ident = { id: "i1", name: "ops", username: "ops", auth: "key" as const, keyPath: "/home/test/.ssh/ops", certPath: null };
  const loadCreds = async (groupDefaults: Record<string, object>) => {
    a.io.handlers.profiles_list = () => [jump];
    a.io.handlers.credentials_list = () => ({ identities: [ident], groupDefaults });
    await a.loadProfiles();
  };

  it("openProfile connects with the linked identity's login and the group's jump host and keepalive", async () => {
    await loadCreds({ prod: { jumpProfileId: "j", keepaliveSecs: 60 }, "prod/db": { identityId: "i1" } });
    script([connected, { status: "connected", connId: "c2" }]);
    await a.openProfile({ ...jump, id: "p1", name: "web", group: "prod", username: "stale", auth: "password", keyPath: null, identityId: "i1" });
    // Nested group: the identity comes from "prod/db", the jump host and keepalive from "prod"
    await a.openProfile({ ...jump, id: "p2", name: "db", group: "prod / db", username: "", auth: "password", keyPath: null });
    expect(reqs()).toMatchObject([
      { profileId: "p1", username: "ops", auth: "key", keyPath: "/home/test/.ssh/ops", jumpProfileId: "j", keepaliveSecs: 60 },
      { profileId: "p2", username: "ops", auth: "key", keyPath: "/home/test/.ssh/ops", jumpProfileId: "j", keepaliveSecs: 60 },
    ]);
  });

  it("jump host prompts use the login the jump host gets from its group", async () => {
    const bastion: Profile = { ...jump, group: "prod", username: "", auth: "password", keyPath: null };
    a.io.handlers.profiles_list = () => [bastion];
    a.io.handlers.credentials_list = () => ({ identities: [{ ...ident, auth: "agent", keyPath: null }], groupDefaults: { prod: { identityId: "i1" } } });
    await a.loadProfiles();
    script([{ status: "authFailed", message: "No agent", hop: "jump" }]);
    const p = a.connectSsh(base({ jumpProfileId: "j", auth: "agent" }), "web-1");
    await settle();
    expect(a.prompt.current).toBeNull();
    expect(await p).toBeNull();
    expect(a.toasts.at(-1)?.message).toBe("ops@jh: No agent");
  });

  it("own values win; a missing identity leaves the copied login; FTP stays anonymous", async () => {
    const { resolveProfile } = await import("./credentials.svelte");
    await loadCreds({ prod: { username: "deploy", jumpProfileId: "j", keepaliveSecs: 60 } });
    const p = { ...jump, id: "p1", group: "prod", username: "alice", keepaliveSecs: 0, jumpProfileId: null };
    expect(resolveProfile(p)).toMatchObject({ username: "alice", keepaliveSecs: 0, jumpProfileId: "j" });
    expect(resolveProfile({ ...p, username: "" }).username).toBe("deploy");
    expect(resolveProfile({ ...p, identityId: "gone" }).username).toBe("alice");
    expect(resolveProfile({ ...p, protocol: "ftp", username: "" }).username).toBe("");
    // The jump host never jumps through itself
    expect(resolveProfile({ ...jump, group: "prod" }).jumpProfileId).toBeNull();
    expect(resolveProfile({ ...p, group: "staging", username: "" }).username).toBe("");
  });

  it("locking clears the identities and group defaults", async () => {
    const { creds } = await import("./credentials.svelte");
    await loadCreds({ prod: { username: "deploy" } });
    expect(creds.identities).toHaveLength(1);
    a.app.vault = "unlocked";
    a.vaultLocked();
    expect(creds.identities).toEqual([]);
    expect(creds.groupDefaults).toEqual({});
  });
});
