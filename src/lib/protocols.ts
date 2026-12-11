import type { Profile, Protocol } from "./api";
import type { TabKind } from "./app.svelte";
import type { IconName } from "../components/Icon.svelte";

export type ProtocolCategory = "terminal" | "files" | "desktop";
export type ProtocolTabKind = "ssh" | "ftp" | "telnet" | "serial" | "s3" | "webdav" | "vnc" | "rdp";

export interface ProtocolMeta {
  id: Protocol;
  label: string;
  badge: string;
  icon: IconName;
  category: ProtocolCategory;
  defaultPort: number;
  tabKind: ProtocolTabKind;
  isFileProtocol: boolean;
  isUnencrypted: boolean;
  canSplit: boolean;
  canSftp: boolean;
  hasSecret: boolean;
}

export const PROTOCOL_META: Record<Protocol, ProtocolMeta> = {
  ssh: {
    id: "ssh",
    label: "SSH",
    badge: "SSH",
    icon: "server",
    category: "terminal",
    defaultPort: 22,
    tabKind: "ssh",
    isFileProtocol: false,
    isUnencrypted: false,
    canSplit: true,
    canSftp: true,
    hasSecret: true,
  },
  ftp: {
    id: "ftp",
    label: "FTP",
    badge: "FTP",
    icon: "sftp",
    category: "files",
    defaultPort: 21,
    tabKind: "ftp",
    isFileProtocol: true,
    isUnencrypted: true,
    canSplit: false,
    canSftp: false,
    hasSecret: true,
  },
  ftps: {
    id: "ftps",
    label: "FTPS",
    badge: "FTPS",
    icon: "sftp",
    category: "files",
    defaultPort: 990,
    tabKind: "ftp",
    isFileProtocol: true,
    isUnencrypted: false,
    canSplit: false,
    canSftp: false,
    hasSecret: true,
  },
  ftpes: {
    id: "ftpes",
    label: "FTPES",
    badge: "FTPES",
    icon: "sftp",
    category: "files",
    defaultPort: 21,
    tabKind: "ftp",
    isFileProtocol: true,
    isUnencrypted: false,
    canSplit: false,
    canSftp: false,
    hasSecret: true,
  },
  telnet: {
    id: "telnet",
    label: "Telnet",
    badge: "TELNET",
    icon: "terminal",
    category: "terminal",
    defaultPort: 23,
    tabKind: "telnet",
    isFileProtocol: false,
    isUnencrypted: true,
    canSplit: false,
    canSftp: false,
    hasSecret: false,
  },
  serial: {
    id: "serial",
    label: "Serial",
    badge: "SERIAL",
    icon: "usb",
    category: "terminal",
    defaultPort: 1,
    tabKind: "serial",
    isFileProtocol: false,
    isUnencrypted: false,
    canSplit: false,
    canSftp: false,
    hasSecret: false,
  },
  s3: {
    id: "s3",
    label: "S3",
    badge: "S3",
    icon: "cloud",
    category: "files",
    defaultPort: 443,
    tabKind: "s3",
    isFileProtocol: true,
    isUnencrypted: false,
    canSplit: false,
    canSftp: false,
    hasSecret: true,
  },
  webdav: {
    id: "webdav",
    label: "WebDAV",
    badge: "WEBDAV",
    icon: "globe",
    category: "files",
    defaultPort: 80,
    tabKind: "webdav",
    isFileProtocol: true,
    isUnencrypted: true,
    canSplit: false,
    canSftp: false,
    hasSecret: true,
  },
  webdavs: {
    id: "webdavs",
    label: "WebDAVS",
    badge: "WEBDAVS",
    icon: "globe",
    category: "files",
    defaultPort: 443,
    tabKind: "webdav",
    isFileProtocol: true,
    isUnencrypted: false,
    canSplit: false,
    canSftp: false,
    hasSecret: true,
  },
  vnc: {
    id: "vnc",
    label: "VNC",
    badge: "VNC",
    icon: "monitor",
    category: "desktop",
    defaultPort: 5900,
    tabKind: "vnc",
    isFileProtocol: false,
    isUnencrypted: true,
    canSplit: false,
    canSftp: false,
    hasSecret: true,
  },
  rdp: {
    id: "rdp",
    label: "RDP",
    badge: "RDP",
    icon: "monitor",
    category: "desktop",
    defaultPort: 3389,
    tabKind: "rdp",
    isFileProtocol: false,
    isUnencrypted: false,
    canSplit: false,
    canSftp: false,
    hasSecret: true,
  },
};

export function getProtocolMeta(protocol?: Protocol | null): ProtocolMeta {
  return (protocol && PROTOCOL_META[protocol]) || PROTOCOL_META.ssh;
}

export function protocolIcon(protocol?: Protocol | null): IconName {
  return getProtocolMeta(protocol).icon;
}

export function tabKindIcon(kind: TabKind): IconName {
  if (kind === "local") return "terminal";
  if (kind === "sftp") return "sftp";
  if (kind === "forwards") return "network";
  return PROTOCOL_META[kind].icon;
}

export function isFileProtocol(protocol?: Protocol | null): boolean {
  return getProtocolMeta(protocol).isFileProtocol;
}

/** Wraps an IPv6 literal in brackets for `host:port` and URLs; other and already bracketed hosts are unchanged */
export const bracketHost = (host: string): string => (host.includes(":") && !host.startsWith("[") ? `[${host}]` : host);

export function formatProfileTarget(
  profile: Pick<Profile, "protocol" | "username" | "host" | "port" | "serial" | "s3" | "webdavPath">,
): string {
  const { host, port, protocol, username, serial, s3 } = profile;
  if (protocol === "serial") return `${host} @ ${serial?.baud ?? 115200}`;
  if (protocol === "s3") {
    const endpoint = (s3?.endpoint || host).replace(/^https?:\/\//i, "").replace(/\/+$/, "");
    return s3?.bucket ? `${endpoint}/${s3.bucket}` : endpoint;
  }
  const defaultPort = getProtocolMeta(protocol).defaultPort;
  const address = port === defaultPort ? host : `${bracketHost(host)}:${port}`;
  return username ? `${username}@${address}` : address;
}

export interface QuickConnectTarget {
  protocol: Protocol;
  /** True when the URI scheme was `sftp://` (opens an SFTP tab instead of SSH terminal) */
  sftp: boolean;
  /** True when an explicit URI scheme (`ssh://`, `sftp://`, `ftp://`, `ftps://`, `ftpes://`, `telnet://`) was used */
  schemeGiven: boolean;
  username: string | null;
  host: string;
  port: number;
  /** Whether the port was written explicitly (used to match a saved profile) */
  portGiven: boolean;
  keyPath: string | null;
  /** Optional remote path from a URI (e.g. `sftp://user@host/var/www`) */
  path: string | null;
}

const URI_SCHEME = /^([a-z][a-z0-9+.-]*):\/\//i;
const URI_PROTOCOLS: Record<string, { protocol: Protocol; sftp: boolean }> = {
  ssh: { protocol: "ssh", sftp: false },
  sftp: { protocol: "ssh", sftp: true },
  ftp: { protocol: "ftp", sftp: false },
  ftps: { protocol: "ftps", sftp: false },
  ftpes: { protocol: "ftpes", sftp: false },
  telnet: { protocol: "telnet", sftp: false },
  s3: { protocol: "s3", sftp: false },
  webdav: { protocol: "webdav", sftp: false },
  webdavs: { protocol: "webdavs", sftp: false },
  vnc: { protocol: "vnc", sftp: false },
  rdp: { protocol: "rdp", sftp: false },
};
const AUTHORITY_RE = /^(?:([^@\s]+)@)?(\[[^\]\s]+\]|[^:\s@[\]]+)(?::(\d{1,5}))?$/;

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Parses a quick-connect target:
 * - URI form: `(ssh|sftp|ftp|ftps|ftpes|telnet)://[user@]host[:port][/path]`
 * - SSH command form: `ssh [-p port] [-i key] [-l user] [user@]host[:port]`
 * - Shorthand form: `[user@]host[:port]`
 */
export function parseQuickConnectUri(input: string): QuickConnectTarget | null {
  let s = input.trim();
  if (!s) return null;

  const schemeMatch = URI_SCHEME.exec(s);
  if (schemeMatch) {
    const mapped = URI_PROTOCOLS[schemeMatch[1].toLowerCase()];
    if (!mapped) return null;
    const rest = s.slice(schemeMatch[0].length);
    if (!rest || /\s/.test(rest)) return null;
    const slash = rest.indexOf("/");
    const authority = slash >= 0 ? rest.slice(0, slash) : rest;
    const rawPath = slash >= 0 ? rest.slice(slash) : null;
    const m = AUTHORITY_RE.exec(authority);
    if (!m) return null;
    const host = m[2].replace(/^\[|\]$/g, "");
    if (!host) return null;
    const defaultPort = PROTOCOL_META[mapped.protocol].defaultPort;
    const port = m[3] ? Number(m[3]) : defaultPort;
    if (port < 1 || port > 65535) return null;
    const username = m[1] ? safeDecode(m[1]) : null;
    const path = rawPath && rawPath.length > 0 ? safeDecode(rawPath) : null;
    return {
      protocol: mapped.protocol,
      sftp: mapped.sftp,
      schemeGiven: true,
      username,
      host,
      port,
      portGiven: !!m[3],
      keyPath: null,
      path,
    };
  }

  let flagPort: number | null = null;
  let keyPath: string | null = null;
  let flagUser: string | null = null;
  if (/^ssh(\s|$)/i.test(s)) {
    const tokens = s.slice(3).trim().split(/\s+/).filter(Boolean);
    const rest: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const flag = /^-([pil])(.*)$/.exec(tokens[i]);
      if (!flag) {
        if (tokens[i].startsWith("-")) return null; // unsupported option
        rest.push(tokens[i]);
        continue;
      }
      const value = flag[2] || tokens[++i];
      if (!value) return null;
      if (flag[1] === "p") {
        if (!/^\d{1,5}$/.test(value)) return null;
        flagPort = Number(value);
      } else if (flag[1] === "i") keyPath = value;
      else flagUser = value;
    }
    if (rest.length !== 1) return null;
    s = rest[0];
  }

  const m = AUTHORITY_RE.exec(s);
  if (!m) return null;
  if (flagPort !== null && m[3]) return null;
  if (flagUser !== null && m[1]) return null;
  const host = m[2].replace(/^\[|\]$/g, "");
  if (!host) return null;
  const port = flagPort ?? (m[3] ? Number(m[3]) : PROTOCOL_META.ssh.defaultPort);
  if (port < 1 || port > 65535) return null;
  return {
    protocol: "ssh",
    sftp: false,
    schemeGiven: false,
    username: m[1] ?? flagUser,
    host,
    port,
    portGiven: flagPort !== null || !!m[3],
    keyPath,
    path: null,
  };
}
