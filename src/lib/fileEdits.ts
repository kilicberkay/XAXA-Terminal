// External editor saves (SFTP auto upload or review save): a file version and one history entry per editor session.
// shortcut: a minimal stand-in for the editor's recordEdit (section 2 of the file versions spec); once that exists,
// recordFileEdit should call it and keep only the external-edit specifics (first before, decoding).
import type { Eol, ExternalEditCapture } from "./api";
import { app } from "./app.svelte";
import { record } from "./history.svelte";
import { recordVersion } from "./versions.svelte";
import { detectEol, toLf } from "../components/fm/util";

export interface FileEdit {
  /** The external edit's id: one session from start watching to stop */
  sessionId: string;
  connId: string;
  path: string;
  /** Server content before and after this save; null for a binary or oversized file (no version, history only) */
  capture: ExternalEditCapture | null | undefined;
}

/** Sessions with a recorded save → the server content before the session's first save (null: that one wasn't text) */
const sessions = new Map<string, string | null>();

const isText = (c: ExternalEditCapture | null | undefined): c is ExternalEditCapture =>
  typeof c?.before === "string" && typeof c.after === "string";

const nameOf = (p: string) => p.slice(p.lastIndexOf("/") + 1) || p;

/** `user@host:port` of the connection's profile, else the connection's label */
function hostOf(connId: string): { host: string; profileId: string | null } {
  const conn = app.connections[connId];
  const p = conn?.profileId ? app.profiles.find((x) => x.id === conn.profileId) : undefined;
  return { host: p ? `${p.username}@${p.host}:${p.port}` : (conn?.label ?? ""), profileId: conn?.profileId ?? null };
}

/** Versions keep decoded text (LF, no BOM) plus the file's line ending and BOM, like the built-in editor saves it */
const eolOf = (raw: string): Eol => (detectEol(raw).eol === "\r\n" ? "crlf" : "lf");

/** A successful external save; never throws */
export async function recordFileEdit({ sessionId, connId, path, capture }: FileEdit): Promise<void> {
  const first = !sessions.has(sessionId);
  const text = isText(capture);
  if (first || (text && sessions.get(sessionId) === null)) sessions.set(sessionId, text ? capture.before : null);
  const { host, profileId } = hostOf(connId);
  const before = sessions.get(sessionId);
  if (text && typeof before === "string") {
    await recordVersion({
      sessionId,
      profileId,
      protocol: "sftp",
      host,
      path,
      before: toLf(before),
      after: toLf(capture.after),
      sudo: false,
      eol: eolOf(before),
      bom: before.charCodeAt(0) === 0xfeff,
    });
  }
  if (first) record("file.edit", nameOf(path), { target: `${host}:${path}` });
}

/** The external edit stopped: its session ends */
export function endFileEdit(sessionId: string): void {
  sessions.delete(sessionId);
}
