// Pure helpers for the file manager (no DOM; tested with Vitest: util.test.ts).
import type { FileEntry } from "../../lib/api";
import type { OverwritePolicy } from "../../lib/settings.svelte";

export type Eol = "\n" | "\r\n" | "\r";
export type TextFormat = { eol: Eol; bom: boolean };

/**
 * Line ending and UTF-8 BOM of text as read from the server. Mixed endings: the most frequent one wins (ties: LF,
 * then CRLF), and a saved file gets that ending on every line; keeping per-line endings through textarea edits is not
 * worth the complexity. Text without line breaks counts as LF.
 */
export function detectEol(raw: string): TextFormat {
  let lf = 0;
  let crlf = 0;
  let cr = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c === 10) lf++;
    else if (c === 13) {
      if (raw.charCodeAt(i + 1) === 10) {
        crlf++;
        i++;
      } else cr++;
    }
  }
  const eol: Eol = crlf > lf && crlf >= cr ? "\r\n" : cr > lf && cr > crlf ? "\r" : "\n";
  return { eol, bom: raw.charCodeAt(0) === 0xfeff };
}

/** Editing and diff form: no BOM, LF only (what a textarea's value gives back anyway). */
export const toLf = (raw: string): string => (raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw).replace(/\r\n?/g, "\n");

/** Back to the file's original form: its line ending and BOM. */
export const restoreEol = (text: string, { eol, bom }: TextFormat): string =>
  (bom ? "\uFEFF" : "") + (eol === "\n" ? text : text.replace(/\n/g, eol));

/** Line endings kept with a file version: "mixed" when more than one kind is used (a lone CR counts as another kind) */
export function eolKind(raw: string): "lf" | "crlf" | "mixed" {
  const crlf = raw.match(/\r\n/g)?.length ?? 0;
  if (crlf && crlf === raw.match(/\r\n|\r|\n/g)?.length) return "crlf";
  return crlf || raw.includes("\r") ? "mixed" : "lf";
}

/** Is it a Windows path? (C:\…, C:/…, \\server\share) Remote paths are always POSIX. */
export const isWinPath = (p: string): boolean => /^[A-Za-z]:/.test(p) || p.startsWith("\\\\");

const isMacOS = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform || navigator.userAgent);
/** Does this local path compare names case-insensitively? Windows, and macOS (APFS/HFS+ default); never for remote paths */
export const caseInsensitiveLocal = (p: string): boolean => isWinPath(p) || isMacOS;

export function joinPath(dir: string, name: string): string {
  if (dir === "") return name;
  const win = isWinPath(dir);
  if (win ? /[\\/]$/.test(dir) : dir.endsWith("/")) return dir + name;
  return dir + (win ? "\\" : "/") + name;
}

/** Safe relative path components below the browsing root. */
export function relativeParts(root: string, path: string): string[] | null {
  const windows = isWinPath(root);
  const split = (p: string) => p.split(windows ? /[\\/]+/ : /\/+/).filter(Boolean);
  const base = split(root);
  const parts = split(path);
  if (windows ? !isWinPath(path) : !path.startsWith("/")) return null;
  if (parts.some((part) => part === "." || part === "..")) return null;
  if (base.length > parts.length || base.some((part, i) => (windows ? part.toLowerCase() : part) !== (windows ? parts[i].toLowerCase() : parts[i])))
    return null;
  const relative = parts.slice(base.length);
  return relative.every(isSafeName) ? relative : null;
}

/** Parent directory; null at the root. On Windows the parent of "C:\" is the drive list (""). */
export function parentPath(p: string): string | null {
  if (p === "") return null;
  if (!isWinPath(p)) {
    const t = p.replace(/\/+$/, "");
    if (t === "") return null;
    const i = t.lastIndexOf("/");
    return i <= 0 ? (t.startsWith("/") ? "/" : null) : t.slice(0, i);
  }
  const t = p.replace(/[\\/]+$/, "");
  // A Windows UNC share root (\\server\share) cannot go further up.
  if (/^\\\\[^\\/]+[\\/][^\\/]+$/.test(t)) return null;
  if (/^[A-Za-z]:$/.test(t)) return "";
  const i = Math.max(t.lastIndexOf("\\"), t.lastIndexOf("/"));
  if (i < 0) return "";
  const head = t.slice(0, i);
  if (/^\\\\[^\\/]+$/.test(head)) return null;
  return /^[A-Za-z]:$/.test(head) ? head + "\\" : head;
}

export function baseName(p: string): string {
  const t = p.replace(isWinPath(p) ? /[\\/]+$/ : /\/+$/, "");
  const parts = t.split(isWinPath(p) ? /[\\/]/ : "/");
  return parts[parts.length - 1] || t;
}

/** Whether a name from the server can be safely appended to a local target (blocks path traversal). */
export const isSafeName = (name: string): boolean =>
  name !== "" && name !== "." && name !== ".." && !/[\\/\0]/.test(name);

export function rwx(mode: number): string {
  const c = "rwxrwxrwx";
  let s = "";
  for (let i = 0; i < 9; i++) s += mode & (1 << (8 - i)) ? c[i] : "-";
  return s;
}

/** 3 digits; 4 digits with setuid/setgid/sticky */
export const toOctal = (mode: number): string => {
  const m = mode & 0o7777;
  return m.toString(8).padStart(m > 0o777 ? 4 : 3, "0");
};

export const parseOctal = (s: string): number | null => (/^[0-7]{3,4}$/.test(s.trim()) ? parseInt(s.trim(), 8) : null);

const sizeFmtCache = new Map<string, Intl.NumberFormat>();

/** locale: for the decimal separator (tr: "1,5 KiB"); units stay the same IEC abbreviations in every language */
export function formatSize(n: number, locale = "en"): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let v = n;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  const digits = u > 0 && v < 10 ? 1 : 0;
  const key = `${locale}:${digits}`;
  let fmt = sizeFmtCache.get(key);
  if (!fmt) {
    if (sizeFmtCache.size >= 32) sizeFmtCache.clear();
    fmt = new Intl.NumberFormat(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits });
    sizeFmtCache.set(key, fmt);
  }
  return `${fmt.format(v)} ${units[u]}`;
}

export const parsePort = (s: string | number): number | null => {
  const t = String(s).trim();
  if (!/^\d{1,5}$/.test(t)) return null;
  const n = Number(t);
  return n >= 1 && n <= 65535 ? n : null;
};

export const isLoopback = (host: string): boolean => {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h);
};

/** Usage percent (0–100, integer); 0 if the total is 0 */
export const usagePct = (used: number, total: number): number =>
  total > 0 ? Math.min(100, Math.max(0, Math.round((used / total) * 100))) : 0;

/**
 * Breadcrumb folding for the 12px monospace path bar (widths are estimates). Segments 1..start-1 fold into "…";
 * the last segment always stays and the root is dropped too when root + "…" + last would not fit.
 */
export function crumbStart(labels: string[], availPx: number): { start: number; root: boolean } {
  const width = (l: string) => l.length * 7.3 + 22; // text + padding + chevron
  const ELLIPSIS = 40;
  const n = labels.length;
  if (n <= 2) return { start: 1, root: true };
  let used = width(labels[0]);
  let start = n - 1;
  for (let i = n - 1; i >= 1; i--) {
    const w = width(labels[i]);
    // reserve room for "…" unless everything fits
    if (i === n - 1 || used + w + (i > 1 ? ELLIPSIS : 0) <= availPx) {
      used += w;
      start = i;
    } else break;
  }
  return { start, root: start === 1 || width(labels[0]) + ELLIPSIS + width(labels[n - 1]) <= availPx };
}

/** Transfer source; conflict rules use size/date/type when known */
/** askOverwrite: an existing target is always asked about, whatever the overwrite rule (Copy differences: a newer target) */
export type Source = { path: string; name: string; askOverwrite?: boolean } & Partial<Pick<FileEntry, "kind" | "size" | "mtime">>;
export type Decision = { action: "skip" } | { action: "write"; name: string; resume: boolean };

/** "Resume" only makes sense when the target is a file smaller than the source */
export const canResume = (src: Source, dst: FileEntry): boolean =>
  dst.kind === "file" && src.kind !== "dir" && src.size != null && dst.size < src.size;

/** "name (1).ext", "name (2).ext"…; appended at the end for folders and names without an extension; a dotfile's leading dot is not an extension */
export function uniqueName(name: string, taken: Pick<Set<string>, "has">, isDir: boolean): string {
  const dot = isDir ? -1 : name.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let i = 1; ; i++) {
    const n = `${stem} (${i})${ext}`;
    if (!taken.has(n)) return n;
  }
}

/** The rule's test for a file over a file: an unknown date or size never counts as newer or different (as in Rust's FolderPolicy) */
const isNewer = (src: Source, dst: FileEntry): boolean => src.mtime != null && dst.mtime != null && src.mtime > dst.mtime;
const sizeDiffers = (src: Source, dst: FileEntry): boolean =>
  src.kind !== "dir" && dst.kind === "file" && src.size != null && src.size !== dst.size;

/** Decision by rule when the target has an item with the same name (dst) ("ask" never arrives here: the user is asked first) */
export function decide(policy: Exclude<OverwritePolicy, "ask">, src: Source, dst: FileEntry, taken: Pick<Set<string>, "has">): Decision {
  const write: Decision = { action: "write", name: src.name, resume: false };
  switch (policy) {
    case "overwrite":
      return write;
    case "newer":
      return isNewer(src, dst) ? write : { action: "skip" };
    case "size":
      return sizeDiffers(src, dst) ? write : { action: "skip" };
    case "sizeOrNewer":
      return sizeDiffers(src, dst) || isNewer(src, dst) ? write : { action: "skip" };
    case "resume":
      return canResume(src, dst) ? { action: "write", name: src.name, resume: true } : { action: "skip" };
    case "rename":
      return { action: "write", name: uniqueName(src.name, taken, src.kind === "dir"), resume: false };
    case "skip":
      return { action: "skip" };
  }
}

/** Filter text: "*" / "?" make a glob over the whole name, otherwise a substring; case-insensitive */
export function nameMatcher(pattern: string): (name: string) => boolean {
  const q = pattern.trim().toLowerCase();
  if (!q) return () => true;
  if (!/[*?]/.test(q)) return (name) => name.toLowerCase().includes(q);
  const body = q.replace(/[.+^$(){}|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  const re = new RegExp("^" + body + "$", "i");
  return (name) => re.test(name);
}

/** Exclude mask: one or more nameMatcher patterns separated by commas or spaces; an empty mask excludes nothing */
export function excludeMatcher(mask: string): (name: string) => boolean {
  const matchers = mask.split(/[\s,]+/).filter(Boolean).map(nameMatcher);
  return (name) => matchers.some((match) => match(name));
}

/** Extension shown in the extension column: "gz" for "a.tar.gz", none for folders and dotfiles like ".bashrc" */
export const extOf = (e: Pick<FileEntry, "name" | "kind">): string => {
  const dot = e.kind === "dir" ? -1 : e.name.lastIndexOf(".");
  return dot > 0 ? e.name.slice(dot + 1).toLowerCase() : "";
};
