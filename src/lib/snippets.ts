// Saved commands (snippets): stored in the vault (api.snippetsGet/Set). Pure helpers (no DOM; node --test: snippets.test.mjs).
import type { Snippet } from "./api";
export type { Snippet };

/** localStorage key of the old version: imported into the vault and deleted once it unlocks */
export const LEGACY_SNIPPETS_KEY = "xaxa.snippets";
export const NAME_MAX = 60;
/** Never typed into a terminal from the compose field: a tab starts completion there, others are keys of their own */
export const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

// shortcut: a fixed pattern catches common destructive commands; a configurable list if users ask
export const RISKY_COMMAND =
  /(^|[\s;&|(])(sudo|rm\s+(-\w+\s+)*-\w*(rf|fr)\w*|reboot|shutdown|poweroff|mkfs(\.\w+)?|dd\s+if=|drop\s+(table|database)|truncate\s+table)(\s|$)/i;

/** Translation key of the form error (shown via `t(key, { max: NAME_MAX })`); null if valid. Translation happens in the caller to keep the module pure. */
export function snippetError(name: string, command: string): string | null {
  const n = name.trim();
  if (!n) return "snippetsLib.nameRequired";
  if (n.length > NAME_MAX) return "snippetsLib.nameTooLong";
  if (!command.trim()) return "snippetsLib.commandRequired";
  return null;
}

/** Validates the saved JSON; a corrupt record or invalid items are skipped */
export function parseSnippets(raw: string | null): Snippet[] {
  let data: unknown;
  try {
    data = JSON.parse(raw ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  const seen = new Set<string>();
  const out: Snippet[] = [];
  for (const x of data) {
    if (typeof x !== "object" || x === null) continue;
    const { id, name, command, execute } = x as Record<string, unknown>;
    if (typeof id !== "string" || !id || seen.has(id)) continue;
    if (typeof name !== "string" || typeof command !== "string" || snippetError(name, command)) continue;
    seen.add(id);
    out.push({ id, name: name.trim(), command, execute: execute === true });
  }
  return out;
}

/** Appends legacy records to the vault's; ones with the same id are skipped */
export function mergeSnippets(current: Snippet[], legacy: Snippet[]): Snippet[] {
  const ids = new Set(current.map((s) => s.id));
  return [...current, ...legacy.filter((s) => !ids.has(s.id))];
}

const VAR_RE = /\{\{\s*([A-Za-z_][\w.-]{0,39})\s*\}\}/g;

/** `{{name}}` variables in the command, in first-seen order and without duplicates */
export function snippetVars(command: string): string[] {
  return [...new Set([...command.matchAll(VAR_RE)].map((m) => m[1]))];
}

/** Fills variables with the given values; a variable without a value becomes empty */
export function fillSnippet(command: string, values: Record<string, string>): string {
  return command.replace(VAR_RE, (_, name: string) => values[name] ?? "");
}

/**
 * Ranks snippets matching the active server's tags or group segments first (stable order within groups).
 * Returns the original array unchanged when no context tokens exist.
 */
export function rankSnippetsForProfile(
  snippets: Snippet[],
  profile: { tags?: string[]; group?: string | null } | null | undefined,
): Snippet[] {
  if (!profile || snippets.length < 2) return snippets;
  const tokens = [
    ...(profile.tags ?? []),
    ...(profile.group ? profile.group.split("/") : []),
  ]
    .map((x) => x.trim().toLowerCase())
    .filter((x) => x.length >= 2);
  if (!tokens.length) return snippets;
  const matched: Snippet[] = [];
  const rest: Snippet[] = [];
  for (const s of snippets) {
    const hay = `${s.name}\n${s.command}`.toLowerCase();
    if (tokens.some((tok) => hay.includes(tok))) matched.push(s);
    else rest.push(s);
  }
  return matched.length ? [...matched, ...rest] : snippets;
}
