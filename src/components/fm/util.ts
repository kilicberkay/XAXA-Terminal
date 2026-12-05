// Dosya yöneticisi için saf yardımcılar (DOM yok; Vitest ile denenir: util.test.ts).

/** Küçük metinlerde değişen satırları, ekleme/silme sonrasındaki kaymaları hesaba katarak işaretler. */
export function reviewLines(before: string, after: string) {
  const left = before.split("\n");
  const right = after.split("\n");
  // ponytail: Büyük metinleri yan yana göster. Sınır: sütun başına 500 satır. Yükseltme: büyük dosyalarda da vurgu istenirse bellek sınırlı diff kullan.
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

/** Windows yolu mu? (C:\…, C:/…, \\sunucu\paylaşım) Uzak yollar her zaman POSIX'tir. */
export const isWinPath = (p: string): boolean => /^[A-Za-z]:/.test(p) || p.startsWith("\\\\");

export function joinPath(dir: string, name: string): string {
  if (dir === "") return name;
  const win = isWinPath(dir);
  if (win ? /[\\/]$/.test(dir) : dir.endsWith("/")) return dir + name;
  return dir + (win ? "\\" : "/") + name;
}

/** Gezinme kökünün altındaki güvenli göreli yol bileşenleri. */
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

/** Üst dizin; kökte null. Windows'ta "C:\" üstü sürücü listesidir (""). */
export function parentPath(p: string): string | null {
  if (p === "") return null;
  if (!isWinPath(p)) {
    const t = p.replace(/\/+$/, "");
    if (t === "") return null;
    const i = t.lastIndexOf("/");
    return i <= 0 ? (t.startsWith("/") ? "/" : null) : t.slice(0, i);
  }
  const t = p.replace(/[\\/]+$/, "");
  // Windows UNC paylaşım kökü (\\sunucu\paylaşım) daha yukarı çıkamaz.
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

/** Sunucudan gelen adın yerel hedefe güvenle eklenebilir olması (yol geçişi engeli). */
export const isSafeName = (name: string): boolean =>
  name !== "" && name !== "." && name !== ".." && !/[\\/\0]/.test(name);

export function rwx(mode: number): string {
  const c = "rwxrwxrwx";
  let s = "";
  for (let i = 0; i < 9; i++) s += mode & (1 << (8 - i)) ? c[i] : "-";
  return s;
}

/** 3 hane; setuid/setgid/sticky varsa 4 hane */
export const toOctal = (mode: number): string => {
  const m = mode & 0o7777;
  return m.toString(8).padStart(m > 0o777 ? 4 : 3, "0");
};

export const parseOctal = (s: string): number | null => (/^[0-7]{3,4}$/.test(s.trim()) ? parseInt(s.trim(), 8) : null);

const sizeFmtCache = new Map<string, Intl.NumberFormat>();

/** locale: ondalık ayırıcı için (tr: "1,5 KiB"); birimler IEC kısaltması olarak her dilde aynı kalır */
export function formatSize(n: number, locale = "en"): string {
  if (n < 1024) return `${n} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let v = n;
  let u = -1;
  do {
    v /= 1024;
    u++;
  } while (v >= 1024 && u < units.length - 1);
  const digits = v < 10 ? 1 : 0;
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

/** Kullanım yüzdesi (0–100, tamsayı); toplam 0 ise 0 */
export const usagePct = (used: number, total: number): number =>
  total > 0 ? Math.min(100, Math.max(0, Math.round((used / total) * 100))) : 0;
