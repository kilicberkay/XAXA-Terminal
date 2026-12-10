// Lightweight Expect / Trigger engine for terminal sessions (SSH, Telnet, Serial).
// Strips ANSI escape sequences and matches plain-text patterns against a small rolling output window.

import type { ExpectRule } from "./api";

const ANSI_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;
const MAX_WINDOW = 512;
const REPEAT_COOLDOWN_MS = 2000;

/** Unescapes `\r`, `\n`, `\t` in user-configured expect responses. */
export function unescapeSend(raw: string): string {
  return raw.replace(/\\([rnt\\])/g, (_, ch: string) => {
    if (ch === "r") return "\r";
    if (ch === "n") return "\n";
    if (ch === "t") return "\t";
    return "\\";
  });
}

export class ExpectRunner {
  private buf = "";
  private fired = new Set<number>();
  private lastFiredAt = new Map<number, number>();
  private rules: ExpectRule[];

  constructor(rules: ExpectRule[]) {
    this.rules = rules.filter((r) => r.pattern.length > 0);
  }

  reset(): void {
    this.buf = "";
    this.fired.clear();
    this.lastFiredAt.clear();
  }

  /** Feeds a chunk of terminal output and returns any responses to write back. */
  feed(chunk: string, now = Date.now()): string[] {
    if (!this.rules.length || !chunk) return [];
    const clean = chunk.replace(ANSI_RE, "");
    if (!clean) return [];
    this.buf = (this.buf + clean).slice(-MAX_WINDOW);
    const lower = this.buf.toLowerCase();

    const replies: string[] = [];
    for (let i = 0; i < this.rules.length; i++) {
      const rule = this.rules[i];
      if (rule.once && this.fired.has(i)) continue;
      if (!rule.once) {
        const last = this.lastFiredAt.get(i);
        if (last !== undefined && now - last < REPEAT_COOLDOWN_MS) continue;
      }
      if (lower.includes(rule.pattern.toLowerCase())) {
        if (rule.once) this.fired.add(i);
        else this.lastFiredAt.set(i, now);
        replies.push(unescapeSend(rule.send));
        // Clear buffer so the matched text doesn't immediately trigger again on the next byte.
        this.buf = "";
        break;
      }
    }
    return replies;
  }
}
