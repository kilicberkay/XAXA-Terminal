// Lightweight Expect / Trigger engine for terminal sessions (SSH, Telnet, Serial).
// Strips ANSI escape sequences and matches plain-text patterns against a small rolling output window.

import type { ExpectRule } from "./api";

const ANSI_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[()*+][0-9A-Za-z]|[@-Z\\-_])/g;
const MAX_WINDOW = 512;
const REPEAT_COOLDOWN_MS = 2000;
/** Before a second prompt of the same output is answered: the server takes the first answer */
const NEXT_ANSWER_MS = 100;
/** Answers of repeating rules without the user typing: ends rules that trigger each other */
const MAX_REPEATS = 200;

/** Unescapes `\r`, `\n`, `\t` in user-configured expect responses. */
export function unescapeSend(raw: string): string {
  return raw.replace(/\\([rnt\\])/g, (_, ch: string) => {
    if (ch === "r") return "\r";
    if (ch === "n") return "\n";
    if (ch === "t") return "\t";
    return "\\";
  });
}

/** A single key such as the space for a pager; anything longer may be a secret */
const isKey = (send: string): boolean => unescapeSend(send).trim().length <= 1;

export class ExpectRunner {
  private buf = "";
  /** Where in `buf` the last answered text ended */
  private done = 0;
  /** Each rule's last answer: when, and where in `buf` its text ended (negative: no longer in the window) */
  private last = new Map<number, { at: number; end: number }>();
  private repeats = 0;
  private rules: ExpectRule[];

  constructor(rules: ExpectRule[]) {
    this.rules = rules.filter((r) => r.pattern.length > 0);
  }

  reset(): void {
    this.buf = "";
    this.done = 0;
    this.last.clear();
    this.repeats = 0;
  }

  /** The user typed */
  typed(): void {
    this.repeats = 0;
  }

  /** The session goes on in this runner (moved from another window): what answers once per session may have done so */
  resume(): void {
    this.rules = this.rules.filter((r) => !r.once);
  }

  /** Feeds a chunk of terminal output and returns any response to write back; "" looks again after `wait` */
  feed(chunk: string, now = Date.now()): string[] {
    if (!this.rules.length) return [];
    const before = this.buf.length;
    this.buf = (this.buf + chunk).replace(ANSI_RE, "");
    const cut = Math.max(0, this.buf.length - MAX_WINDOW);
    this.buf = this.buf.slice(cut);
    this.done = Math.max(0, this.done - cut);
    for (const last of this.last.values()) last.end -= cut;

    for (let i = 0; i < this.rules.length; i++) {
      const last = this.last.get(i);
      if (this.spent(i) || (last && now - last.at < REPEAT_COOLDOWN_MS)) continue;
      const end = this.find(i, chunk ? before - cut : this.buf.length);
      if (end < 0) continue;
      if (!this.rules[i].once) this.repeats++;
      this.last.set(i, { at: now, end });
      this.done = end;
      return [unescapeSend(this.rules[i].send)];
    }
    return [];
  }

  /** Milliseconds until a prompt that is waiting at the end of the output can be answered; null when there is none */
  wait(now = Date.now()): number | null {
    let wait: number | null = null;
    for (let i = 0; i < this.rules.length; i++) {
      if (this.spent(i) || this.find(i, this.buf.length) < 0) continue;
      const last = this.last.get(i);
      const ms = Math.max(NEXT_ANSWER_MS, last ? last.at + REPEAT_COOLDOWN_MS - now : 0);
      wait = Math.min(wait ?? ms, ms);
    }
    return wait;
  }

  private spent(i: number): boolean {
    return this.rules[i].once ? this.last.has(i) : this.repeats >= MAX_REPEATS;
  }

  /** The end of the rule's first text to answer, -1 without one. The output from `fresh` on has just arrived. */
  private find(i: number, fresh: number): number {
    const { pattern, send } = this.rules[i];
    const last = this.last.get(i);
    const text = this.buf.toLowerCase();
    const pat = pattern.toLowerCase();
    for (let at = text.indexOf(pat, this.done); at >= 0; at = text.indexOf(pat, at + 1)) {
      const end = at + pat.length;
      const isFresh = end > fresh;
      const waiting = !this.buf.slice(end).trim();
      // A prompt that came during the cooldown and has passed is not answered. A possible secret is sent again only
      // for a new prompt, not for the same one drawn again, so never to one that came during the cooldown.
      if (!last) {
        if (isFresh || waiting || fresh < this.buf.length) return end;
      } else if (isKey(send) ? isFresh || waiting : isFresh && this.newPrompt(last.end, at, send)) return end;
    }
    return -1;
  }

  /** Whether whole lines came between a rule's last answer and `at`: not only the rest of that prompt and the answer's echo */
  private newPrompt(from: number, at: number, send: string): boolean {
    if (from < 0) return true;
    const between = this.buf.slice(from, at).replace(unescapeSend(send).trim(), "");
    return /[^\x00-\x20]/.test(between.slice(between.indexOf("\n") + 1, between.lastIndexOf("\n") + 1));
  }
}
