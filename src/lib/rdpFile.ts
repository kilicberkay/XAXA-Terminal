// Microsoft Remote Desktop (.rdp) file parser and serializer.

export interface ParsedRdpFile {
  host: string;
  port: number;
  username?: string;
  domain?: string;
  width?: number;
  height?: number;
  scaleFactor?: number;
  quality?: "lan" | "balanced" | "low";
  clipboard?: boolean;
  multiMonitor?: boolean;
}

export interface SerializeRdpFileOptions {
  host: string;
  port?: number;
  username?: string;
  domain?: string | null;
  width?: number | null;
  height?: number | null;
  scaleFactor?: number | null;
  quality?: string | null;
  clipboard?: boolean | null;
  multiMonitor?: boolean | null;
}

const DEFAULT_RDP_PORT = 3389;

function parsePort(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = trimmed.startsWith("0x") || trimmed.startsWith("0X")
    ? Number.parseInt(trimmed.slice(2), 16)
    : Number(trimmed);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
  return n;
}

function parseFullAddress(raw: string): { host: string; port?: number } | null {
  const value = raw.trim();
  if (!value) return null;

  // Bracketed IPv6: [::1] or [::1]:3390
  if (value.startsWith("[")) {
    const closeIdx = value.indexOf("]");
    if (closeIdx <= 1) return null;
    const host = value.slice(1, closeIdx).trim();
    if (!host) return null;
    const rest = value.slice(closeIdx + 1).trim();
    if (!rest) return { host };
    if (rest.startsWith(":")) {
      const port = parsePort(rest.slice(1));
      return port !== null ? { host, port } : { host };
    }
    return { host };
  }

  // Unbracketed IPv6 (multiple colons) — treat entire string as host
  const firstColon = value.indexOf(":");
  const lastColon = value.lastIndexOf(":");
  if (firstColon !== -1 && firstColon !== lastColon) {
    return { host: value };
  }

  // IPv4 or hostname with optional :port
  if (firstColon !== -1) {
    const host = value.slice(0, firstColon).trim();
    if (!host) return null;
    const port = parsePort(value.slice(firstColon + 1));
    return port !== null ? { host, port } : { host };
  }

  return { host: value };
}

function parseIntValue(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const n = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(n) ? n : null;
}

/** Parses Microsoft `.rdp` file content into structured connection options, or null if no valid host. */
export function parseRdpFile(raw: string): ParsedRdpFile | null {
  // Strip UTF-8 / UTF-16 BOM if present
  const cleaned = raw.replace(/^[\uFEFF\uFFFE]/, "");
  const lines = cleaned.split(/\r?\n/);

  let host: string | null = null;
  let addressPort: number | undefined;
  let serverPort: number | undefined;
  let username: string | undefined;
  let usernameDomain: string | undefined;
  let explicitDomain: string | undefined;
  let width: number | undefined;
  let height: number | undefined;
  let scaleFactor: number | undefined;
  let clipboard: boolean | undefined;
  let multiMonitor: boolean | undefined;
  let sessionBpp: number | undefined;
  let connectionType: number | undefined;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const firstColon = trimmed.indexOf(":");
    if (firstColon <= 0) continue;
    const secondColon = trimmed.indexOf(":", firstColon + 1);
    if (secondColon === -1) continue;

    const key = trimmed.slice(0, firstColon).trim().toLowerCase();
    const value = trimmed.slice(secondColon + 1);

    switch (key) {
      case "full address": {
        const parsed = parseFullAddress(value);
        if (parsed) {
          host = parsed.host;
          if (parsed.port !== undefined) addressPort = parsed.port;
        }
        break;
      }
      case "server port": {
        const p = parsePort(value);
        if (p !== null) serverPort = p;
        break;
      }
      case "username": {
        const v = value.trim();
        if (v) {
          const slashIdx = v.indexOf("\\");
          if (slashIdx > 0 && slashIdx < v.length - 1) {
            usernameDomain = v.slice(0, slashIdx).trim();
            username = v.slice(slashIdx + 1).trim();
          } else {
            username = v;
          }
        }
        break;
      }
      case "domain": {
        const v = value.trim();
        if (v) explicitDomain = v;
        break;
      }
      case "desktopwidth": {
        const n = parseIntValue(value);
        if (n !== null && n > 0) width = n;
        break;
      }
      case "desktopheight": {
        const n = parseIntValue(value);
        if (n !== null && n > 0) height = n;
        break;
      }
      case "desktopscalefactor": {
        const n = parseIntValue(value);
        if (n !== null && n >= 100 && n <= 500) scaleFactor = n;
        break;
      }
      case "redirectclipboard": {
        const n = parseIntValue(value);
        if (n === 1) clipboard = true;
        else if (n === 0) clipboard = false;
        break;
      }
      case "use multimon": {
        const n = parseIntValue(value);
        if (n === 1) multiMonitor = true;
        else if (n === 0) multiMonitor = false;
        break;
      }
      case "session bpp": {
        const n = parseIntValue(value);
        if (n !== null && n > 0) sessionBpp = n;
        break;
      }
      case "connection type": {
        const n = parseIntValue(value);
        if (n !== null) connectionType = n;
        break;
      }
    }
  }

  if (!host) return null;

  const result: ParsedRdpFile = {
    host,
    port: addressPort ?? serverPort ?? DEFAULT_RDP_PORT,
  };

  if (username !== undefined) result.username = username;
  const domain = explicitDomain ?? usernameDomain;
  if (domain !== undefined) result.domain = domain;
  if (width !== undefined) result.width = width;
  if (height !== undefined) result.height = height;
  if (scaleFactor !== undefined) result.scaleFactor = scaleFactor;
  if (clipboard !== undefined) result.clipboard = clipboard;
  if (multiMonitor !== undefined) result.multiMonitor = multiMonitor;

  if (sessionBpp === 16) {
    result.quality = "low";
  } else if (sessionBpp === 32) {
    result.quality = connectionType === 6 ? "lan" : "balanced";
  } else if (connectionType === 6) {
    result.quality = "lan";
  }

  return result;
}

/** Serializes connection options to CRLF-delimited `.rdp` content compatible with Windows `mstsc.exe`. */
export function serializeRdpFile(opts: SerializeRdpFileOptions): string {
  const host = opts.host.trim();
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const port = opts.port ?? DEFAULT_RDP_PORT;

  const lines: string[] = [];
  lines.push(
    port !== DEFAULT_RDP_PORT
      ? `full address:s:${formattedHost}:${port}`
      : `full address:s:${formattedHost}`,
  );
  lines.push(`server port:i:${port}`);

  if (opts.username && opts.username.trim()) {
    lines.push(`username:s:${opts.username.trim()}`);
  }
  if (opts.domain && opts.domain.trim()) {
    lines.push(`domain:s:${opts.domain.trim()}`);
  }
  if (typeof opts.width === "number" && Number.isFinite(opts.width) && opts.width > 0) {
    lines.push(`desktopwidth:i:${Math.round(opts.width)}`);
  }
  if (typeof opts.height === "number" && Number.isFinite(opts.height) && opts.height > 0) {
    lines.push(`desktopheight:i:${Math.round(opts.height)}`);
  }
  if (
    typeof opts.scaleFactor === "number" &&
    Number.isFinite(opts.scaleFactor) &&
    opts.scaleFactor >= 100 &&
    opts.scaleFactor <= 500
  ) {
    lines.push(`desktopscalefactor:i:${Math.round(opts.scaleFactor)}`);
  }

  if (opts.quality === "low") {
    lines.push("session bpp:i:16");
    lines.push("connection type:i:1");
  } else if (opts.quality === "lan") {
    lines.push("session bpp:i:32");
    lines.push("connection type:i:6");
  } else if (opts.quality === "balanced") {
    lines.push("session bpp:i:32");
    lines.push("connection type:i:4");
  }

  if (typeof opts.clipboard === "boolean") {
    lines.push(`redirectclipboard:i:${opts.clipboard ? 1 : 0}`);
  }
  if (typeof opts.multiMonitor === "boolean") {
    lines.push(`use multimon:i:${opts.multiMonitor ? 1 : 0}`);
  }

  return `${lines.join("\r\n")}\r\n`;
}
