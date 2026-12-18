// Lightweight Expect / Trigger engine for terminal sessions (SSH, Telnet, Serial).
// Strips ANSI escape sequences and matches plain-text patterns against a small rolling output window.

import type { ExpectRule } from "./api";

const ANSI_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[()*+][0-9A-Za-z]|[@-Z\\-_])/g;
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
    this.buf = (this.buf + chunk).replace(ANSI_RE, "").slice(-MAX_WINDOW);
    if (!this.buf) return [];
    const lower = this.buf.toLowerCase();

    const replies: string[] = [];
    for (let i = 0; i < this.rules.length; i++) {
      const rule = this.rules[i];
      if (rule.once && this.fired.has(i)) continue;
      if (!rule.once) {
        const last = this.lastFiredAt.get(i);
        if (last !== undefined && now - last < REPEAT_COOLDOWN_MS) continue;
      }
      const pat = rule.pattern.toLowerCase();
      const idx = lower.indexOf(pat);
      if (idx !== -1) {
        if (rule.once) this.fired.add(i);
        else this.lastFiredAt.set(i, now);
        replies.push(unescapeSend(rule.send));
        // Advance past the matched text so it doesn't trigger again while preserving any trailing output.
        this.buf = this.buf.slice(idx + pat.length);
        break;
      }
    }
    return replies;
  }
}
