import { describe, expect, it } from "vitest";
import { parseRdpFile, serializeRdpFile } from "./rdpFile";

describe("rdpFile", () => {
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
});
