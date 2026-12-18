// Small syntax highlighter for the text editor (no dependencies). Output is always HTML-escaped.
// shortcut: line-based regexes; multi-line strings/comments (e.g. YAML blocks, heredocs) are not colored. Switch to a real parser if needed.

export type Lang = "json" | "yaml" | "shell" | "ini";

const CLASS = {
  com: "text-muted italic",
  str: "text-emerald-700 dark:text-emerald-400",
  num: "text-amber-700 dark:text-amber-300",
  key: "text-sky-700 dark:text-sky-300",
  kw: "text-fuchsia-700 dark:text-fuchsia-400",
  var: "text-orange-700 dark:text-orange-300",
} as const;
type Kind = keyof typeof CLASS;

const STR = String.raw`"(?:[^"\\\n]|\\.)*"|'[^'\n]*'`;
const NUM = String.raw`\b-?\d+(?:\.\d+)?\b`;

/** Order matters: the first matching rule wins */
const RULES: Record<Lang, [Kind, string][]> = {
  json: [
    ["key", String.raw`"(?:[^"\\\n]|\\.)*"(?=\s*:)`],
    ["str", String.raw`"(?:[^"\\\n]|\\.)*"`],
    ["num", NUM],
    ["kw", String.raw`\b(?:true|false|null)\b`],
  ],
  yaml: [
    ["com", String.raw`(?:^|[ \t])#.*`],
    ["key", String.raw`^[ \t]*(?:- +)?[^\s#:'"][^:#\n]*(?=:(?:\s|$))`],
    ["str", STR],
    ["kw", String.raw`\b(?:true|false|null|yes|no|on|off)\b`],
    ["num", NUM],
  ],
  shell: [
    ["com", String.raw`(?:^|[ \t])#.*`],
    ["str", STR],
    ["var", String.raw`\$(?:\{[^}\n]*\}|[A-Za-z_]\w*|[0-9#?@*$!-])`],
    ["key", String.raw`^[ \t]*(?:export[ \t]+)?[A-Za-z_]\w*(?==)`],
    ["kw", String.raw`\b(?:if|then|else|elif|fi|for|while|until|do|done|case|esac|in|function|return|export|local|readonly|source|exit)\b`],
  ],
  ini: [
    ["com", String.raw`^[ \t]*[#;].*|[ \t]#.*`],
    ["kw", String.raw`^[ \t]*\[[^\]\n]*\]`],
    ["key", String.raw`^[ \t]*[\w.-]+(?=[ \t]*[=:])|^[ \t]*[\w.-]+(?=[ \t]+\S)`],
    ["str", STR],
    ["num", NUM],
  ],
};

const COMPILED = Object.fromEntries(
  Object.entries(RULES).map(([lang, rules]) => [lang, new RegExp(rules.map(([, re]) => `(${re})`).join("|"), "gm")]),
) as Record<Lang, RegExp>;

const escapeHtml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Language by file name; null if unknown (no highlighting) */
export function languageOf(path: string): Lang | null {
  const name = path.split("/").pop()?.toLowerCase() ?? "";
  if (/\.(json|jsonc)$/.test(name)) return "json";
  if (/\.(ya?ml)$/.test(name)) return "yaml";
  if (/\.(sh|bash|zsh|ksh)$/.test(name) || /^\.?(env|bashrc|zshrc|profile|bash_profile)$/.test(name) || /^\.env\./.test(name))
    return "shell";
  if (/\.(conf|ini|cfg|cnf|toml|service|timer|socket|properties)$/.test(name) || /^(nginx|httpd)\b/.test(name)) return "ini";
  return null;
}

export function highlight(text: string, lang: Lang): string {
  const re = COMPILED[lang];
  const rules = RULES[lang];
  const parts: string[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (!m[0]) continue;
    let i = -1;
    for (let k = 1; k < m.length; k++) {
      if (m[k] !== undefined) {
        i = k - 1;
        break;
      }
    }
    if (i < 0) continue;
    if (m.index > last) parts.push(escapeHtml(text.slice(last, m.index)));
    parts.push(`<span class="${CLASS[rules[i][0]]}">${escapeHtml(m[0])}</span>`);
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(escapeHtml(text.slice(last)));
  return parts.join("");
}

const MAX_LINE_CACHE = 60_000;
const EVICT_TO = 48_000;

/** Line-based cached highlighting: a single-line edit in a large file gets a 99% cache hit rate. */
export function highlightLines(text: string, lang: Lang, cache: Map<string, string>): string {
  const lines = text.split("\n");
  const out = new Array<string>(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) {
      out[i] = "";
      continue;
    }
    let hit = cache.get(line);
    if (hit === undefined) {
      hit = highlight(line, lang);
      cache.set(line, hit);
    }
    out[i] = hit;
  }
  if (cache.size > MAX_LINE_CACHE) {
    let drop = cache.size - EVICT_TO;
    for (const k of cache.keys()) {
      cache.delete(k);
      if (--drop <= 0) break;
    }
  }
  return out.join("\n");
}
