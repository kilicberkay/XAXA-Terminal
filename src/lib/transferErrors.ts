// Transfer failures: backend error strings ("err.key" or "err.key|{json params}") sorted into kinds the UI
// can explain and act on, plus the automatic retry schedule and a plain-text report for support.
import { fmtDate, t as tr } from "./i18n.svelte";
import { errorText } from "./toast.svelte";
import type { Transfer } from "./transfers.svelte";

export type ErrorKind =
  | "permission" | "notFound" | "space" | "quota" | "readOnly" | "busy" | "server"
  | "connection" | "closed" | "auth" | "resume" | "locked" | "diskFull" | "nameRefused" | "unsafeName" | "specialEntry" | "exists" | "partial"
  | "unknown";
export type ErrorAction = "retry" | "restart" | "reveal" | "copy";
export interface ErrorInfo {
  raw: string;
  key: string;
  kind: ErrorKind;
  code?: number;
  reply?: string;
  transient: boolean;
  actions: ErrorAction[];
}
export interface FailedItem {
  rel: string;
  /** Raw backend error string */
  error: string;
}

const KINDS: Record<string, ErrorKind> = {
  "err.ftp.denied": "permission",
  "err.ftp.nameRefused": "nameRefused",
  "err.ftp.nameEncoding": "unsafeName",
  "err.fs.denied": "permission",
  "err.ftp.unavailable": "notFound",
  "err.fs.notFound": "notFound",
  "err.ftp.noSpace": "space",
  "err.sftp.noSpace": "space",
  "err.ftp.quota": "quota",
  "err.sftp.quota": "quota",
  "err.sftp.readOnly": "readOnly",
  "err.ftp.busy": "busy",
  // The server's per-user/address login limit: a transfer session may get a place once another one ends
  "err.ftp.tooManyConnections": "busy",
  "err.ftp.serverError": "server",
  "err.ftp.closedByServer": "closed",
  "err.ftp.dataFailed": "connection",
  "err.ftp.dataUnreachable": "connection",
  "err.ftp.connectionLost": "connection",
  // FTP's "connection closed" (FTP_CLOSED in ftp.rs), not a missing file: that is err.ftp.unavailable
  "err.ftp.notFound": "connection",
  "err.sftp.timeout": "connection",
  // S3/WebDAV transport failures (connect, reset, a stalled server)
  "err.http.connection": "connection",
  // The complete upload waits under a temporary name: the next try only has to rename it
  "err.webdav.moveKept": "server",
  "err.ftp.notLoggedIn": "auth",
  "err.ftp.cannotResume": "resume",
  "err.ftp.resumeMismatch": "resume",
  "err.fs.locked": "locked",
  "err.fs.diskFull": "diskFull",
  "err.fs.unsafeName": "unsafeName",
  "err.fs.notUtf8": "unsafeName",
  "err.fs.special": "specialEntry",
  "err.fs.exists": "exists",
  "err.sftp.skipped": "partial",
  "err.ftp.skipped": "partial",
};

/** Delays (ms) of the automatic retries per transient kind; the number of entries is the number of tries */
export const RETRY_DELAYS: Partial<Record<ErrorKind, number[]>> = {
  busy: [2_000, 8_000, 30_000],
  server: [2_000, 8_000, 30_000],
  // A 421 also closes the session: the close event pauses the job until the connection is back
  closed: [2_000, 8_000, 30_000],
  // An FTP transfer session that drops emits no close event (browsing goes on): retried, resuming its kept part. If
  // the whole connection dropped, its close event pauses the job waiting for the retry instead
  connection: [2_000, 8_000, 30_000],
  space: [30_000],
  locked: [2_000, 8_000],
};

const ACTIONS: Partial<Record<ErrorKind, ErrorAction[]>> = {
  permission: ["retry", "reveal", "copy"],
  nameRefused: ["retry", "reveal", "copy"],
  // Retrying would write over the sibling the name collides with
  unsafeName: ["reveal", "copy"],
  specialEntry: ["reveal", "copy"],
  notFound: ["reveal", "copy"],
  readOnly: ["reveal", "copy"],
  quota: ["copy"],
  resume: ["restart", "copy"],
};

function parse(raw: string): { key: string; params: Record<string, unknown> } {
  const m = /^(err\.[\w.]+)(?:\|(\{.*\}))?$/s.exec(raw);
  if (!m) return { key: "", params: {} };
  try {
    const params: unknown = m[2] ? JSON.parse(m[2]) : {};
    return { key: m[1], params: params && typeof params === "object" ? (params as Record<string, unknown>) : {} };
  } catch {
    return { key: m[1], params: {} };
  }
}

export function classify(raw: string): ErrorInfo {
  const { key, params } = parse(raw);
  const code = Number(params.code);
  let kind = KINDS[key] ?? "unknown";
  // A generic FTP error with a 4xx reply is a transient negative reply (RFC 959): worth retrying; others are not
  if (key === "err.ftp.error" && code >= 400 && code < 500) kind = "server";
  return {
    raw,
    key,
    kind,
    code: params.code != null && Number.isFinite(code) ? code : undefined,
    reply: typeof params.reply === "string" ? params.reply : undefined,
    transient: kind in RETRY_DELAYS,
    actions: ACTIONS[kind] ?? ["retry", "copy"],
  };
}

export const kindTitle = (kind: ErrorKind): string => tr(`transfers.kind.${kind}.title`);
export const kindHint = (kind: ErrorKind): string => tr(`transfers.kind.${kind}.hint`);

/** Failed entries of a partial folder transfer (*.skipped); entries escaping the transfer root are dropped */
export function failedItems(raw: string | null): FailedItem[] {
  if (!raw) return [];
  const { key, params } = parse(raw);
  if (!key.endsWith(".skipped")) return [];
  try {
    const items: unknown = typeof params.items === "string" ? JSON.parse(params.items) : params.items;
    if (!Array.isArray(items)) return [];
    return items.filter(
      (i): i is FailedItem =>
        typeof i?.rel === "string" && typeof i.error === "string" && i.rel !== "" &&
        !i.rel.startsWith("/") && !i.rel.split("/").includes(".."),
    ).map(({ rel, error }) => ({ rel, error }));
  } catch {
    return [];
  }
}

export function groupFailed(items: FailedItem[]): { kind: ErrorKind; items: FailedItem[] }[] {
  const groups = new Map<ErrorKind, FailedItem[]>();
  for (const i of items) {
    const kind = classify(i.error).kind;
    groups.set(kind, [...(groups.get(kind) ?? []), i]);
  }
  return [...groups].map(([kind, items]) => ({ kind, items })).sort((a, b) => b.items.length - a.items.length);
}

const time = (ms: number | undefined) => (ms ? fmtDate(ms, { dateStyle: "short", timeStyle: "medium" }) : "-");

/** Plain-text details for support: paths, sizes, times and the error; no credentials are part of a Transfer */
export function errorReport(t: Transfer): string {
  const lines = [
    `Name: ${t.name}`,
    `Direction: ${t.direction}`,
    `From: ${t.from}`,
    `To: ${t.to}`,
    `Protocol: ${t.protocol ?? "sftp"}`,
    `Status: ${t.status}`,
    `Bytes: ${t.done} / ${t.total}`,
    `Started: ${time(t.startedAt)}`,
    `Finished: ${time(t.finishedAt)}`,
    `Automatic retries: ${t.attempt}`,
  ];
  if (t.skippedByPolicy) lines.push(`Skipped by rule: ${t.skippedByPolicy}`);
  if (t.error) {
    const info = classify(t.error);
    lines.push(`Error: ${errorText(t.error)}`, `Kind: ${info.kind}`);
    // A partial job's raw string carries the item list, which is printed readably below
    if (info.kind !== "partial") lines.push(`Raw: ${t.error}`);
    // An FTP reply already starts with its code ("553 Could not create file.")
    if (info.code !== undefined && !info.reply?.startsWith(String(info.code))) lines.push(`Code: ${info.code}`);
    if (info.reply) lines.push(`Reply: ${info.reply}`);
    const items = failedItems(t.error);
    if (items.length) {
      lines.push(`Failed items (${items.length}):`);
      for (const i of items) lines.push(`  ${i.rel}: ${errorText(i.error)} [${i.error}]`);
    }
  }
  return lines.join("\n");
}
