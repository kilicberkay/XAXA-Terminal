// Kayıtlı komutlar (snippet): kasada saklanır (api.snippetsGet/Set). Saf yardımcılar (DOM yok; node --test: snippets.test.mjs).
import type { Snippet } from "./api";
export type { Snippet };

/** Eski sürümün localStorage anahtarı: kasa açılınca içeri alınıp silinir */
export const LEGACY_SNIPPETS_KEY = "xaxa.snippets";
export const NAME_MAX = 60;

/** Form hatasının çeviri anahtarı (`t(key, { max: NAME_MAX })` ile gösterilir); geçerliyse null. Modül saf kalsın diye çeviri çağıranda. */
export function snippetError(name: string, command: string): string | null {
  const n = name.trim();
  if (!n) return "snippetsLib.nameRequired";
  if (n.length > NAME_MAX) return "snippetsLib.nameTooLong";
  if (!command.trim()) return "snippetsLib.commandRequired";
  return null;
}

/** Kayıtlı JSON'u doğrular; bozuk kayıt veya geçersiz öğeler atlanır */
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

/** Eski kayıtları kasadakilere ekler; aynı id'li olanlar atlanır */
export function mergeSnippets(current: Snippet[], legacy: Snippet[]): Snippet[] {
  const ids = new Set(current.map((s) => s.id));
  return [...current, ...legacy.filter((s) => !ids.has(s.id))];
}

const VAR_RE = /\{\{\s*([A-Za-z_][\w.-]{0,39})\s*\}\}/g;

/** Komuttaki `{{ad}}` değişkenleri, ilk görülme sırasıyla ve tekrarsız */
export function snippetVars(command: string): string[] {
  return [...new Set([...command.matchAll(VAR_RE)].map((m) => m[1]))];
}

/** Değişkenleri verilen değerlerle doldurur; değeri olmayan değişken boş kalır */
export function fillSnippet(command: string, values: Record<string, string>): string {
  return command.replace(VAR_RE, (_, name: string) => values[name] ?? "");
}
