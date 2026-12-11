import { describe, expect, it } from "vitest";
import {
  bracketHost,
  formatProfileTarget,
  getProtocolMeta,
  isFileProtocol,
  parseQuickConnectUri,
  PROTOCOL_META,
  protocolIcon,
  tabKindIcon,
} from "./protocols";
import type { Protocol } from "./api";

describe("PROTOCOL_META", () => {
  const ALL: Protocol[] = ["ssh", "ftp", "ftps", "ftpes", "telnet", "serial", "s3", "webdav", "webdavs", "vnc", "rdp"];

  it("defines metadata for every protocol with consistent defaults", () => {
    expect(Object.keys(PROTOCOL_META).sort()).toEqual([...ALL].sort());
    for (const p of ALL) {
      const m = PROTOCOL_META[p];
      expect(m.id).toBe(p);
      expect(m.label.length).toBeGreaterThan(0);
      expect(m.badge.length).toBeGreaterThan(0);
      expect(["terminal", "files", "desktop"]).toContain(m.category);
      expect(m.defaultPort).toBeGreaterThan(0);
    }
  });

  it("classifies file protocols, unencrypted protocols, and capabilities accurately", () => {
    expect(PROTOCOL_META.ssh).toMatchObject({
      icon: "server",
      category: "terminal",
      defaultPort: 22,
      tabKind: "ssh",
      isFileProtocol: false,
      isUnencrypted: false,
      canSplit: true,
      canSftp: true,
      hasSecret: true,
    });
    expect(PROTOCOL_META.ftp).toMatchObject({
      icon: "sftp",
      category: "files",
      defaultPort: 21,
      tabKind: "ftp",
      isFileProtocol: true,
      isUnencrypted: true,
      canSplit: false,
      canSftp: false,
      hasSecret: true,
    });
    expect(PROTOCOL_META.ftps).toMatchObject({
      icon: "sftp",
      category: "files",
      defaultPort: 990,
      tabKind: "ftp",
      isFileProtocol: true,
      isUnencrypted: false,
      hasSecret: true,
    });
    expect(PROTOCOL_META.ftpes).toMatchObject({
      icon: "sftp",
      category: "files",
      defaultPort: 21,
      tabKind: "ftp",
      isFileProtocol: true,
      isUnencrypted: false,
      hasSecret: true,
    });
    expect(PROTOCOL_META.telnet).toMatchObject({
      icon: "terminal",
      category: "terminal",
      defaultPort: 23,
      tabKind: "telnet",
      isFileProtocol: false,
      isUnencrypted: true,
      canSplit: false,
      canSftp: false,
      hasSecret: false,
    });
    expect(PROTOCOL_META.serial).toMatchObject({
      icon: "usb",
      category: "terminal",
      defaultPort: 1,
      tabKind: "serial",
      isFileProtocol: false,
      isUnencrypted: false,
      canSplit: false,
      canSftp: false,
      hasSecret: false,
    });
    expect(PROTOCOL_META.s3).toMatchObject({
      icon: "cloud",
      category: "files",
      defaultPort: 443,
      tabKind: "s3",
      isFileProtocol: true,
      isUnencrypted: false,
      hasSecret: true,
    });
    expect(PROTOCOL_META.webdav).toMatchObject({
      icon: "globe",
      category: "files",
      defaultPort: 80,
      tabKind: "webdav",
      isFileProtocol: true,
      isUnencrypted: true,
      hasSecret: true,
    });
    expect(PROTOCOL_META.webdavs).toMatchObject({
      icon: "globe",
      category: "files",
      defaultPort: 443,
      tabKind: "webdav",
      isFileProtocol: true,
      isUnencrypted: false,
      hasSecret: true,
    });
    expect(PROTOCOL_META.vnc).toMatchObject({
      icon: "monitor",
      category: "desktop",
      defaultPort: 5900,
      tabKind: "vnc",
      isFileProtocol: false,
      isUnencrypted: true,
      canSplit: false,
      canSftp: false,
      hasSecret: true,
    });
    expect(PROTOCOL_META.rdp).toMatchObject({
      icon: "monitor",
      category: "desktop",
      defaultPort: 3389,
      tabKind: "rdp",
      isFileProtocol: false,
      isUnencrypted: false,
      canSplit: false,
      canSftp: false,
      hasSecret: true,
    });
  });

  it("helpers fall back to ssh when protocol is omitted or null", () => {
    expect(getProtocolMeta(undefined)).toBe(PROTOCOL_META.ssh);
    expect(getProtocolMeta(null)).toBe(PROTOCOL_META.ssh);
    expect(protocolIcon(undefined)).toBe("server");
    expect(protocolIcon("serial")).toBe("usb");
    expect(protocolIcon("telnet")).toBe("terminal");
    expect(protocolIcon("ftps")).toBe("sftp");
    expect(isFileProtocol("ftp")).toBe(true);
    expect(isFileProtocol("ftps")).toBe(true);
    expect(isFileProtocol("ftpes")).toBe(true);
    expect(isFileProtocol("s3")).toBe(true);
    expect(isFileProtocol("webdav")).toBe(true);
    expect(isFileProtocol("webdavs")).toBe(true);
    expect(protocolIcon("s3")).toBe("cloud");
    expect(protocolIcon("webdav")).toBe("globe");
    expect(protocolIcon("webdavs")).toBe("globe");
    expect(protocolIcon("vnc")).toBe("monitor");
    expect(isFileProtocol("vnc")).toBe(false);
    expect(protocolIcon("rdp")).toBe("monitor");
    expect(isFileProtocol("rdp")).toBe(false);
    expect(isFileProtocol("ssh")).toBe(false);
    expect(isFileProtocol("serial")).toBe(false);
    expect(isFileProtocol(undefined)).toBe(false);
  });

  it("tabKindIcon maps all tab kinds consistently", () => {
    expect(tabKindIcon("local")).toBe("terminal");
    expect(tabKindIcon("ssh")).toBe("server");
    expect(tabKindIcon("sftp")).toBe("sftp");
    expect(tabKindIcon("ftp")).toBe("sftp");
    expect(tabKindIcon("telnet")).toBe("terminal");
    expect(tabKindIcon("serial")).toBe("usb");
    expect(tabKindIcon("s3")).toBe("cloud");
    expect(tabKindIcon("webdav")).toBe("globe");
    expect(tabKindIcon("vnc")).toBe("monitor");
    expect(tabKindIcon("rdp")).toBe("monitor");
    expect(tabKindIcon("forwards")).toBe("network");
  });
});

describe("bracketHost", () => {
  it("brackets IPv6 literals only", () => {
    expect(bracketHost("::1")).toBe("[::1]");
    expect(bracketHost("2001:db8::5")).toBe("[2001:db8::5]");
    expect(bracketHost("[::1]")).toBe("[::1]");
    expect(bracketHost("192.0.2.10")).toBe("192.0.2.10");
    expect(bracketHost("host.example")).toBe("host.example");
  });
});

describe("formatProfileTarget", () => {
  it("omits default ports and includes custom ports", () => {
    expect(formatProfileTarget({ protocol: "ssh", username: "root", host: "srv.example", port: 22 })).toBe("root@srv.example");
    expect(formatProfileTarget({ protocol: "ssh", username: "root", host: "srv.example", port: 2222 })).toBe("root@srv.example:2222");
    expect(formatProfileTarget({ protocol: "ftps", username: "ops", host: "nas.local", port: 990 })).toBe("ops@nas.local");
    expect(formatProfileTarget({ protocol: "ftps", username: "ops", host: "nas.local", port: 9900 })).toBe("ops@nas.local:9900");
    expect(formatProfileTarget({ protocol: "telnet", username: "", host: "router.local", port: 23 })).toBe("router.local");
    expect(formatProfileTarget({ protocol: "telnet", username: "", host: "router.local", port: 2323 })).toBe("router.local:2323");
    expect(formatProfileTarget({ protocol: "s3", username: "AKIA", host: "s3.amazonaws.com", port: 443, s3: { endpoint: "https://s3.us-east-1.amazonaws.com", region: "us-east-1", bucket: "assets" } })).toBe("s3.us-east-1.amazonaws.com/assets");
    expect(formatProfileTarget({ protocol: "webdav", username: "alice", host: "dav.local", port: 80 })).toBe("alice@dav.local");
    expect(formatProfileTarget({ protocol: "webdavs", username: "alice", host: "dav.local", port: 8443 })).toBe("alice@dav.local:8443");
    expect(formatProfileTarget({ protocol: "vnc", username: "", host: "desktop.local", port: 5900 })).toBe("desktop.local");
    expect(formatProfileTarget({ protocol: "vnc", username: "", host: "desktop.local", port: 5901 })).toBe("desktop.local:5901");
    expect(formatProfileTarget({ protocol: "rdp", username: "admin", host: "win.local", port: 3389 })).toBe("admin@win.local");
    expect(formatProfileTarget({ protocol: "rdp", username: "admin", host: "win.local", port: 3390 })).toBe("admin@win.local:3390");
  });

  it("brackets IPv6 addresses when a non-default port is shown", () => {
    expect(formatProfileTarget({ protocol: "ssh", username: "u", host: "::1", port: 22 })).toBe("u@::1");
    expect(formatProfileTarget({ protocol: "ssh", username: "u", host: "::1", port: 2200 })).toBe("u@[::1]:2200");
  });

  it("formats serial targets with device and baud rate", () => {
    expect(formatProfileTarget({ protocol: "serial", username: "", host: "/dev/ttyUSB0", port: 1 })).toBe("/dev/ttyUSB0 @ 115200");
    expect(
      formatProfileTarget({
        protocol: "serial",
        username: "",
        host: "COM3",
        port: 1,
        serial: { baud: 9600, dataBits: 8, parity: "none", stopBits: 1, flowControl: "none" },
      }),
    ).toBe("COM3 @ 9600");
  });
});

describe("parseQuickConnectUri", () => {
  it("parses URI schemes with default and explicit ports and optional paths", () => {
    expect(parseQuickConnectUri("ssh://alice@example.com")).toEqual({
      protocol: "ssh",
      sftp: false,
      schemeGiven: true,
      username: "alice",
      host: "example.com",
      port: 22,
      portGiven: false,
      keyPath: null,
      path: null,
    });
    expect(parseQuickConnectUri("sftp://deploy@prod.internal:2222/var/www")).toEqual({
      protocol: "ssh",
      sftp: true,
      schemeGiven: true,
      username: "deploy",
      host: "prod.internal",
      port: 2222,
      portGiven: true,
      keyPath: null,
      path: "/var/www",
    });
    expect(parseQuickConnectUri("ftp://files.example.com/pub")).toEqual({
      protocol: "ftp",
      sftp: false,
      schemeGiven: true,
      username: null,
      host: "files.example.com",
      port: 21,
      portGiven: false,
      keyPath: null,
      path: "/pub",
    });
    expect(parseQuickConnectUri("FTPS://user@nas.local")).toEqual({
      protocol: "ftps",
      sftp: false,
      schemeGiven: true,
      username: "user",
      host: "nas.local",
      port: 990,
      portGiven: false,
      keyPath: null,
      path: null,
    });
    expect(parseQuickConnectUri("ftpes://user@nas.local:2121")).toEqual({
      protocol: "ftpes",
      sftp: false,
      schemeGiven: true,
      username: "user",
      host: "nas.local",
      port: 2121,
      portGiven: true,
      keyPath: null,
      path: null,
    });
    expect(parseQuickConnectUri("telnet://[::1]:2323")).toEqual({
      protocol: "telnet",
      sftp: false,
      schemeGiven: true,
      username: null,
      host: "::1",
      port: 2323,
      portGiven: true,
      keyPath: null,
      path: null,
    });
    expect(parseQuickConnectUri("s3://AKIA@s3.us-east-1.amazonaws.com/my-bucket")).toEqual({
      protocol: "s3",
      sftp: false,
      schemeGiven: true,
      username: "AKIA",
      host: "s3.us-east-1.amazonaws.com",
      port: 443,
      portGiven: false,
      keyPath: null,
      path: "/my-bucket",
    });
    expect(parseQuickConnectUri("webdav://alice@dav.example.com/files")).toEqual({
      protocol: "webdav",
      sftp: false,
      schemeGiven: true,
      username: "alice",
      host: "dav.example.com",
      port: 80,
      portGiven: false,
      keyPath: null,
      path: "/files",
    });
    expect(parseQuickConnectUri("webdavs://alice@cloud.example.com:8443/remote.php/dav")).toEqual({
      protocol: "webdavs",
      sftp: false,
      schemeGiven: true,
      username: "alice",
      host: "cloud.example.com",
      port: 8443,
      portGiven: true,
      keyPath: null,
      path: "/remote.php/dav",
    });
    expect(parseQuickConnectUri("vnc://desktop.local")).toEqual({
      protocol: "vnc",
      sftp: false,
      schemeGiven: true,
      username: null,
      host: "desktop.local",
      port: 5900,
      portGiven: false,
      keyPath: null,
      path: null,
    });
    expect(parseQuickConnectUri("vnc://10.0.0.5:5901")).toEqual({
      protocol: "vnc",
      sftp: false,
      schemeGiven: true,
      username: null,
      host: "10.0.0.5",
      port: 5901,
      portGiven: true,
      keyPath: null,
      path: null,
    });
    expect(parseQuickConnectUri("rdp://win.local")).toEqual({
      protocol: "rdp",
      sftp: false,
      schemeGiven: true,
      username: null,
      host: "win.local",
      port: 3389,
      portGiven: false,
      keyPath: null,
      path: null,
    });
    expect(parseQuickConnectUri("rdp://Administrator@192.0.2.8:3390")).toEqual({
      protocol: "rdp",
      sftp: false,
      schemeGiven: true,
      username: "Administrator",
      host: "192.0.2.8",
      port: 3390,
      portGiven: true,
      keyPath: null,
      path: null,
    });
  });

  it("parses shorthand [user@]host[:port] and ssh CLI forms", () => {
    expect(parseQuickConnectUri("root@10.0.0.1:2200")).toEqual({
      protocol: "ssh",
      sftp: false,
      schemeGiven: false,
      username: "root",
      host: "10.0.0.1",
      port: 2200,
      portGiven: true,
      keyPath: null,
      path: null,
    });
    expect(parseQuickConnectUri("ssh -i ~/.ssh/id_ed25519 -p 2222 -l ops host.local")).toEqual({
      protocol: "ssh",
      sftp: false,
      schemeGiven: false,
      username: "ops",
      host: "host.local",
      port: 2222,
      portGiven: true,
      keyPath: "~/.ssh/id_ed25519",
      path: null,
    });
  });

  it.each([
    "",
    "   ",
    "http://example.com",
    "gopher://host",
    "ssh://",
    "ssh://[]",
    "ssh://user@host:0",
    "ssh://user@host:70000",
    "ftp://user@host with space",
    "u@[]",
    "u@h:0",
    "ssh -x u@h",
  ])("rejects invalid input: %j", (bad) => {
    expect(parseQuickConnectUri(bad)).toBeNull();
  });
});
