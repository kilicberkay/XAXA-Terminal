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

/**
 * One line that adds OSC 7 reporting to the shell (sent only when the user asks).
 * Leading space: with HISTCONTROL=ignorespace/ignoreboth it stays out of bash history.
 * zsh: precmd hook (add-zsh-hook already prevents duplicates). bash: prepended to PROMPT_COMMAND;
 * if it is an array only the first element changes, the rest are kept. Running it twice does not register twice.
 * %, spaces and control characters in the path are percent-encoded; non-ASCII characters go raw as UTF-8.
 * The hook's exit code ($?) is preserved so the prompt/other hooks are not affected.
 */
export const OSC7_HOOK =
  " __xaxa_osc7(){ local r=$? p=$PWD o= c; while [ -n \"$p\" ]; do c=${p:0:1}; p=${p:1}; " +
  "case $c in %|' '|[[:cntrl:]]) o=$o$(printf '%%%02X' \"'$c\");; *) o=$o$c;; esac; done; " +
  "printf '\\033]7;file://%s%s\\033\\\\' \"${HOSTNAME:-$HOST}\" \"$o\"; return $r; }; " +
  "if [ -n \"$ZSH_VERSION\" ]; then autoload -Uz add-zsh-hook && add-zsh-hook precmd __xaxa_osc7; " +
  "elif [ -n \"$BASH_VERSION\" ]; then case \";${PROMPT_COMMAND[*]-};\" in *__xaxa_osc7*) ;; " +
  "*) PROMPT_COMMAND=\"__xaxa_osc7${PROMPT_COMMAND:+;$PROMPT_COMMAND}\";; esac; fi\r";

/** A path containing control characters, backslash (fish) or exclamation mark (csh/tcsh) may be misinterpreted if written to the terminal */
export const unsafeForTerminal = (path: string): boolean => /[\x00-\x1f\x7f\\!]/.test(path);

/** ` cd -- '<path>'` + Enter; single quotes escaped as `'\''`, leading space keeps it out of history */
export const cdLine = (path: string): string => ` cd -- '${path.replaceAll("'", "'\\''")}'\r`;
