// Pure helpers for folder sync (OSC 7) between the terminal and the file panel.

/** OSC 7 data (`file://host/path`) → absolute path; null if not a file URL */
export function parseOsc7(data: string): string | null {
  const m = /^file:\/\/[^/]*(\/.*)$/s.exec(data);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1]; // unencoded raw path (e.g. a lone %)
  }
}

/** OSC 7 host part, lowercased ("" for `file:///path`); null if not a file URL */
export const osc7Host = (data: string): string | null => /^file:\/\/([^/]*)\//.exec(data)?.[1].toLowerCase() ?? null;

/** OSC 9;9 (ConEmu / Windows Terminal working directory): `9;"C:\path"` or unquoted; undefined when not 9;9 */
export function parseOsc99(data: string): string | undefined {
  const m = /^9;(.*)$/s.exec(data);
  return m ? m[1].replace(/^"(.*)"$/s, "$1") : undefined;
}

/**
 * A local folder reported by a shell, or null. The text is untrusted: a UNC or device path (`\\host\share`,
 * `//host/share`, `\\?\…`) is never used (opening one leaks NTLM credentials), nor an automount folder that reaches
 * other machines (`/net/host`, macOS `/Network/…`), a relative path or control characters. `/C:/x` (OSC 7 from a
 * Windows shell) becomes `C:/x`.
 */
export function localCwd(path: string): string | null {
  // Handle both `/C:/x` and bare `/C:` OSC 7 paths from Windows shells
  const p = /^\/[A-Za-z]:(?:[\\/]|$)/.test(path) ? (path.length === 3 ? `${path.slice(1)}/` : path.slice(1)) : path;
  if (p.length > 4096 || /^[\\/]{2}/.test(p) || /[\x00-\x1f\x7f]/.test(p) || /^\/+(?:net|network)(?:\/|$)/i.test(p))
    return null;
  return /^(?:[A-Za-z]:[\\/]|\/)/.test(p) ? p : null;
}

/**
 * Whether an OSC 7 host names this machine: empty, `localhost` or `name` (case-insensitive; a short name and its FQDN
 * match either way). On Windows `name` is the NetBIOS name, the DNS host name cut to 15 characters, so a longer
 * reported name matches by that prefix. Not a security check (any output can claim any host); it tells a local
 * shell's report from one by ssh run inside the pane.
 */
export function isLocalHost(host: string, name: string): boolean {
  const h = host.toLowerCase();
  const n = name.toLowerCase();
  if (h === "" || h === "localhost") return true;
  if (!n) return false;
  const short = (s: string): string => s.split(".")[0];
  return h === n || short(h) === n || short(n) === h || (n.length === 15 && short(h).startsWith(n));
}

/** Plain `wsl.exe` (shown only when the distros could not be listed): its distro, and so its folders, are unknown */
export const isPlainWsl = (shell: string | null): boolean => /(?:^|[\\/])wsl(?:\.exe)?$/i.test(shell ?? "");

/** Git Bash `/c/x` → `C:\x`: the folder a native Windows shell process starts in */
export function windowsCwd(path: string): string {
  const m = /^\/([A-Za-z])(\/.*)?$/.exec(path);
  return m ? `${m[1].toUpperCase()}:${(m[2] ?? "/").replaceAll("/", "\\")}` : path;
}

/**
 * OSC 9;4 progress (ConEmu, Windows Terminal): "4;state;percent". State 0 clears it (null); 1 normal, 2 error,
 * 3 indeterminate, 4 paused; the percent is clamped to 0-100. undefined when the data is not a progress report.
 */
export function parseOscProgress(data: string): { state: 1 | 2 | 3 | 4; value: number } | null | undefined {
  const m = /^4;([0-4])(?:;(\d{1,3}))?$/.exec(data);
  if (!m) return undefined;
  const state = Number(m[1]);
  if (state === 0) return null;
  return { state: state as 1 | 2 | 3 | 4, value: Math.min(100, Number(m[2] ?? 0)) };
}

/**
 * bash/zsh part of the hook. zsh: precmd hook (add-zsh-hook already prevents duplicates). bash: prepended to
 * PROMPT_COMMAND; if it is an array only the first element changes, the rest are kept. Running it twice does not
 * register twice. %, spaces and control characters in the path are percent-encoded; non-ASCII characters go raw as
 * UTF-8. The hook's exit code ($?) is preserved so the prompt/other hooks are not affected. Unset variables are read
 * with a default (`${X-}`) so `set -u` shells don't fail.
 */
const POSIX_OSC7 =
  "__xaxa_osc7(){ local r=$? p=$PWD o= c; while [ -n \"$p\" ]; do c=${p:0:1}; p=${p:1}; " +
  "case $c in %|' '|[[:cntrl:]]) o=$o$(printf '%%%02X' \"'$c\");; *) o=$o$c;; esac; done; " +
  "printf '\\033]7;file://%s%s\\007' \"${HOSTNAME:-${HOST-}}\" \"$o\"; return $r; }; " +
  "if [ -n \"${ZSH_VERSION-}\" ]; then autoload -Uz add-zsh-hook && add-zsh-hook precmd __xaxa_osc7; " +
  "elif [ -n \"${BASH_VERSION-}\" ]; then case \";${PROMPT_COMMAND[*]-};\" in *__xaxa_osc7*) ;; " +
  "*) PROMPT_COMMAND=\"__xaxa_osc7${PROMPT_COMMAND:+;$PROMPT_COMMAND}\";; esac; fi";

/** fish part: reports on every prompt like precmd; defining the function again replaces it (no duplicate handler) */
const FISH_OSC7 =
  "function __xaxa_osc7 --on-event fish_prompt; " +
  "printf \"\\e]7;file://%s%s\\a\" $hostname (string escape --style=url -- $PWD); end";

/**
 * Single quotes for both POSIX shells and fish: `'\''` splits the same way in both, and neither part has a backslash
 * right before a quote (fish reads `\'` inside single quotes as an escaped quote).
 */
const bothQuoted = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;

/**
 * True only in fish, without reading a variable (no "unbound variable" under `set -u`): fish unescapes `\\` inside
 * single quotes, POSIX shells keep both backslashes.
 */
const IS_FISH = `test '\\\\' = "\\\\"`;

/**
 * One line that adds OSC 7 reporting to the shell (sent only when the user asks or the profile opts in). Each branch
 * is a quoted string the other shell family only parses, never runs: fish and bash/zsh can't parse each other's
 * function syntax. Leading space: kept out of history (fish; bash with HISTCONTROL=ignorespace/ignoreboth).
 */
export const OSC7_HOOK = ` ${IS_FISH} && eval ${bothQuoted(FISH_OSC7)}; ${IS_FISH} || eval ${bothQuoted(POSIX_OSC7)}\r`;

/** A path containing control characters, backslash (fish) or exclamation mark (csh/tcsh) may be misinterpreted if written to the terminal */
export const unsafeForTerminal = (path: string): boolean => /[\x00-\x1f\x7f\\!]/.test(path);

/** ` cd -- '<path>'` + Enter; single quotes escaped as `'\''`, leading space keeps it out of history */
export const cdLine = (path: string): string => ` cd -- '${path.replaceAll("'", "'\\''")}'\r`;

/**
 * Extracts a likely POSIX remote file path from a terminal text selection.
 * Strips surrounding quotes, trailing punctuation and `:line[:col]` suffixes (compiler/log output).
 * Resolves relative paths (`./foo`, `../bar`, `a/b`) against `cwd` when known.
 */
export function extractRemotePath(selection: string, cwd: string | null): string | null {
  let s = selection.trim();
  if (!s || /[\r\n\x00-\x1f\x7f]/.test(s) || s.length > 512) return null;
  // Strip matching or stray outer quotes / brackets
  s = s.replace(/^['"`(<[]+/, "").replace(/['"`>),;\]]+$/, "");
  // Strip trailing :line or :line:col (e.g. /var/log/app.log:42:5 or '/var/log/app.log':42:5)
  s = s.replace(/:\d+(?::\d+)?$/, "").replace(/['"`>),;\]]+$/, "");
  if (!s || /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) return null; // ignore URLs
  if (/[*?<>|&;$`\\]/.test(s)) return null;

  // Absolute or home-relative path
  if (s.startsWith("/") || s.startsWith("~/")) {
    return s.length > 1 ? s : null;
  }
  // Relative path with a slash or explicit dot-slash, resolved against cwd
  if (cwd && (s.startsWith("./") || s.startsWith("../") || s.includes("/"))) {
    const base = cwd.endsWith("/") ? cwd.slice(0, -1) : cwd;
    const parts = `${base}/${s}`.split("/");
    const norm: string[] = [];
    for (const part of parts) {
      if (!part || part === ".") continue;
      if (part === "..") norm.pop();
      else norm.push(part);
    }
    return norm.length ? `/${norm.join("/")}` : null;
  }
  return null;
}
