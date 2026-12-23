// @vitest-environment node
import { describe, expect, it } from "vitest";
import { decodeRdpFile, parseRdpFile, serializeRdpFile } from "./rdpFile";

describe("rdpFile", () => {
  it("decodes the UTF-16LE file mstsc saves (with BOM), UTF-16BE, and UTF-8 with or without a BOM", () => {
    const text = "full address:s:192.0.2.30:3389\r\nusername:s:deploy\r\n";
    const utf16 = (le: boolean) => {
      const b = new Uint8Array(2 + text.length * 2);
      b.set(le ? [0xff, 0xfe] : [0xfe, 0xff]);
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        b[2 + i * 2 + (le ? 0 : 1)] = c & 0xff;
        b[2 + i * 2 + (le ? 1 : 0)] = c >> 8;
      }
      return b.buffer;
    };
    const utf8 = new TextEncoder().encode(text);
    const utf8Bom = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8]);
    for (const bytes of [utf16(true), utf16(false), utf8.buffer, utf8Bom.buffer]) {
      expect(decodeRdpFile(bytes)).toBe(text);
      expect(parseRdpFile(decodeRdpFile(bytes))).toMatchObject({ host: "192.0.2.30", port: 3389, username: "deploy" });
    }
  });

  it("parses a full Windows .rdp file with CRLF line endings", () => {
    const raw = [
      "full address:s:10.0.0.42:3390",
      "username:s:alice",
      "domain:s:CORP",
      "desktopwidth:i:1920",
      "desktopheight:i:1080",
      "desktopscalefactor:i:150",
      "redirectclipboard:i:1",
      "use multimon:i:1",
      "session bpp:i:32",
      "connection type:i:6",
    ].join("\r\n");

    expect(parseRdpFile(raw)).toEqual({
      host: "10.0.0.42",
      port: 3390,
      username: "alice",
      domain: "CORP",
      width: 1920,
      height: 1080,
      scaleFactor: 150,
      clipboard: true,
      multiMonitor: true,
      quality: "lan",
    });
  });

  it("strips UTF-8 and UTF-16 BOMs and handles LF line endings and case-insensitive keys", () => {
    const withUtf8Bom = "\uFEFFFull Address:s:rdp.example.com\nServer Port:i:4000\nRedirectClipboard:i:0\nUse MultiMon:i:0\nSession BPP:i:16\n";
    expect(parseRdpFile(withUtf8Bom)).toEqual({
      host: "rdp.example.com",
      port: 4000,
      clipboard: false,
      multiMonitor: false,
      quality: "low",
    });

    const withUtf16Bom = "\uFFFEfull address:s:winbox.local\nsession bpp:i:32\n";
    expect(parseRdpFile(withUtf16Bom)).toEqual({
      host: "winbox.local",
      port: 3389,
      quality: "balanced",
    });
  });

  it("handles IPv6 addresses with and without port", () => {
    expect(parseRdpFile("full address:s:[::1]:3390\n")).toEqual({
      host: "::1",
      port: 3390,
    });

    expect(parseRdpFile("full address:s:[2001:db8::1]\nserver port:i:3391\n")).toEqual({
      host: "2001:db8::1",
      port: 3391,
    });

    expect(parseRdpFile("full address:s:fe80::1\n")).toEqual({
      host: "fe80::1",
      port: 3389,
    });
  });

  it("splits DOMAIN\\user in username when explicit domain is absent, and prefers explicit domain", () => {
    expect(parseRdpFile("full address:s:srv1\nusername:s:ACME\\jdoe\n")).toEqual({
      host: "srv1",
      port: 3389,
      domain: "ACME",
      username: "jdoe",
    });

    expect(
      parseRdpFile("full address:s:srv1\nusername:s:ACME\\jdoe\ndomain:s:OVERRIDE\n"),
    ).toEqual({
      host: "srv1",
      port: 3389,
      domain: "OVERRIDE",
      username: "jdoe",
    });
  });

  it("uses port from full address over server port fallback and defaults to 3389", () => {
    expect(parseRdpFile("full address:s:host1:3395\nserver port:i:3399\n")).toEqual({
      host: "host1",
      port: 3395,
    });

    expect(parseRdpFile("full address:s:host1\n")).toEqual({
      host: "host1",
      port: 3389,
    });
  });

  it("ignores out-of-range desktopscalefactor values", () => {
    expect(parseRdpFile("full address:s:host1\ndesktopscalefactor:i:50\n")).toEqual({
      host: "host1",
      port: 3389,
    });
    expect(parseRdpFile("full address:s:host1\ndesktopscalefactor:i:600\n")).toEqual({
      host: "host1",
      port: 3389,
    });
  });

  it("returns null when no valid host is present", () => {
    expect(parseRdpFile("")).toBeNull();
    expect(parseRdpFile("username:s:alice\ndesktopwidth:i:1280\n")).toBeNull();
    expect(parseRdpFile("full address:s:   \n")).toBeNull();
  });

  it("serializes with CRLF and round-trips cleanly including IPv6", () => {
    const serialized = serializeRdpFile({
      host: "::1",
      port: 3390,
      username: "admin",
      domain: "LAB",
      width: 2560,
      height: 1440,
      scaleFactor: 125,
      quality: "lan",
      clipboard: true,
      multiMonitor: false,
    });

    expect(serialized).toContain("\r\n");
    expect(serialized).toContain("full address:s:[::1]:3390\r\n");
    expect(serialized).toContain("connection type:i:6\r\n");
    expect(parseRdpFile(serialized)).toEqual({
      host: "::1",
      port: 3390,
      username: "admin",
      domain: "LAB",
      width: 2560,
      height: 1440,
      scaleFactor: 125,
      quality: "lan",
      clipboard: true,
      multiMonitor: false,
    });
  });

  it("serializes default port without suffix in full address", () => {
    const serialized = serializeRdpFile({
      host: "prod-rdp.internal",
      port: 3389,
      quality: "balanced",
    });

    expect(serialized).toContain("full address:s:prod-rdp.internal\r\n");
    expect(serialized).toContain("server port:i:3389\r\n");
    expect(parseRdpFile(serialized)).toEqual({
      host: "prod-rdp.internal",
      port: 3389,
      quality: "balanced",
    });
  });

  it("maps enablecredsspsupport:i:0 to TLS security and only TLS back", () => {
    const tls = serializeRdpFile({ host: "192.0.2.7", security: "tls" });
    expect(tls).toContain("enablecredsspsupport:i:0\r\n");
    expect(parseRdpFile(tls)?.security).toBe("tls");

    for (const security of ["auto", "nla", null]) {
      expect(serializeRdpFile({ host: "192.0.2.7", security })).not.toContain("enablecredsspsupport");
    }
    expect(parseRdpFile("full address:s:192.0.2.7\r\nenablecredsspsupport:i:1\r\n")?.security).toBeUndefined();
  });

  it("round-trips RD Gateway, printer, smart card, admin session, alternate shell and load balance info", () => {
    const text = serializeRdpFile({
      host: "192.0.2.7",
      gateway: " gw.example.com:8443 ",
      printers: true,
      smartcards: false,
      adminSession: true,
      startProgram: "C:\\Tools\\app.exe /x",
      loadBalanceInfo: "tsv://MS Terminal Services Plugin.1.Pool",
    });
    for (const line of [
      "gatewayhostname:s:gw.example.com:8443",
      "gatewayusagemethod:i:1",
      "gatewayprofileusagemethod:i:1",
      "redirectprinters:i:1",
      "redirectsmartcards:i:0",
      "administrative session:i:1",
      "alternate shell:s:C:\\Tools\\app.exe /x",
      "loadbalanceinfo:s:tsv://MS Terminal Services Plugin.1.Pool",
    ]) {
      expect(text).toContain(`${line}\r\n`);
    }
    expect(parseRdpFile(text)).toMatchObject({
      gateway: "gw.example.com:8443",
      printers: true,
      smartcards: false,
      adminSession: true,
      startProgram: "C:\\Tools\\app.exe /x",
      loadBalanceInfo: "tsv://MS Terminal Services Plugin.1.Pool",
    });

    // Unset options are not written (admin session only when on)
    const plain = serializeRdpFile({ host: "192.0.2.7", gateway: "  ", adminSession: false, startProgram: null });
    expect(plain).not.toMatch(/gateway|administrative|alternate shell|loadbalanceinfo|redirectprinters|redirectsmartcards/);
    expect(parseRdpFile(plain)).toEqual({ host: "192.0.2.7", port: 3389 });

    // A gateway the file says not to use is not imported
    for (const usage of [0, 4]) {
      expect(parseRdpFile(`full address:s:192.0.2.7\r\ngatewayhostname:s:gw.example.com\r\ngatewayusagemethod:i:${usage}\r\n`)?.gateway).toBeUndefined();
    }
    expect(parseRdpFile("full address:s:192.0.2.7\r\ngatewayhostname:s:gw.example.com\r\ngatewayusagemethod:i:2\r\n")?.gateway).toBe("gw.example.com");
  });
});

describe("sound and microphone in .rdp files", () => {
  const read = (line: string) => parseRdpFile(`full address:s:192.0.2.7\r\n${line}\r\n`);

  it("reads audiomode: only 0 plays the sound on this computer", () => {
    expect(read("audiomode:i:0")?.audio).toBe(true);
    expect(read("audiomode:i:1")?.audio).toBe(false);
    expect(read("audiomode:i:2")?.audio).toBe(false);
    expect(read("audiomode:i:9")).toEqual({ host: "192.0.2.7", port: 3389 });
    expect(read("audiocapturemode:i:1")?.microphone).toBe(true);
    expect(read("audiocapturemode:i:0")?.microphone).toBe(false);
  });

  it("writes them so that mstsc keeps the choice", () => {
    const off = serializeRdpFile({ host: "192.0.2.7", audio: false, microphone: true });
    expect(off).toContain("audiomode:i:2\r\n");
    expect(off).toContain("audiocapturemode:i:1\r\n");
    expect(parseRdpFile(off)).toMatchObject({ audio: false, microphone: true });
    expect(parseRdpFile(serializeRdpFile({ host: "192.0.2.7", audio: true, microphone: false }))).toMatchObject({ audio: true, microphone: false });
    expect(serializeRdpFile({ host: "192.0.2.7" })).not.toContain("audio");
  });
});

describe("serializeRdpFile control characters", () => {
  it("cannot inject extra settings through line breaks in profile fields", () => {
    const out = serializeRdpFile({
      host: "srv\r\nalternate shell:s:evil",
      username: "bob\nadministrative session:i:1",
      domain: "CORP\r",
      gateway: "gw\nx:s:y",
      startProgram: "notepad\r\nredirectprinters:i:1",
      loadBalanceInfo: "lb\u0000\n",
    });
    const lines = out.split("\r\n").filter(Boolean);
    expect(lines.filter((l) => l.startsWith("alternate shell:"))).toEqual(["alternate shell:s:notepadredirectprinters:i:1"]);
    expect(lines).not.toContain("administrative session:i:1");
    expect(lines).toContain("username:s:bobadministrative session:i:1");
    expect(lines).toContain("domain:s:CORP");
    expect(lines).toContain("loadbalanceinfo:s:lb");
    expect(out).not.toMatch(/[\u0000-\u0009\u000b\u000c\u000e-\u001f]/);
    expect(out.split("\r\n").every((l) => !l.includes("\n") && !l.includes("\r"))).toBe(true);
  });
});
