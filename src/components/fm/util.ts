// Pure helpers for the file manager (no DOM; tested with Vitest: util.test.ts).

/** Marks changed lines in small texts, accounting for shifts after insertions/deletions. */
export function reviewLines(before: string, after: string) {
  const left = before.split("\n");
  const right = after.split("\n");
  // ponytail: show large texts side by side. Limit: 500 lines per column. Upgrade: use a memory-bounded diff if large files need highlighting too.
  if (left.length > 500 || right.length > 500) return null;
  const width = right.length + 1;
  const matches = new Uint16Array((left.length + 1) * width);
  for (let i = left.length - 1; i >= 0; i--) {
    for (let j = right.length - 1; j >= 0; j--) {
      const cell = i * width + j;
      matches[cell] = left[i] === right[j]
        ? 1 + matches[cell + width + 1]
        : Math.max(matches[cell + width], matches[cell + 1]);
    }
  }
  const oldLines = left.map((text) => ({ text, changed: true }));
  const newLines = right.map((text) => ({ text, changed: true }));
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    const cell = i * width + j;
    if (left[i] === right[j]) {
      oldLines[i++].changed = false;
      newLines[j++].changed = false;
    } else if (matches[cell + width] >= matches[cell + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return { oldLines, newLines };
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
