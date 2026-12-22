// What TerminalPane reads from xterm for a terminal that moves to another pane or window, and its search patterns
import type { Terminal } from "@xterm/xterm";

/**
 * What a running program set up, for a terminal that moves: the alternate screen with its text and cursor, and the
 * modes it turned on. Without them a full-screen program would lose the mouse and could stay blank until it redraws.
 * shortcut: colors come back when the program draws; use addon-serialize if that shows.
 */
export function programState(t: Terminal): string {
  let out = "";
  const b = t.buffer.active;
  if (b.type === "alternate") {
    out += "\x1b[?1049h";
    for (let y = 0; y < t.rows; y++) {
      const line = b.getLine(b.baseY + y)?.translateToString(true);
      if (line) out += `\x1b[${y + 1};1H${line}`;
    }
    out += `\x1b[${b.cursorY + 1};${b.cursorX + 1}H`;
  }
  const m = t.modes;
  const core = (t as unknown as {
    _core?: { coreService?: { isCursorHidden?: boolean }; coreMouseService?: { activeEncoding?: string } };
  })._core;
  const on = (n: number) => `\x1b[?${n}h`;
  if (m.applicationCursorKeysMode) out += on(1);
  if (m.applicationKeypadMode) out += "\x1b=";
  if (m.bracketedPasteMode) out += on(2004);
  if (m.insertMode) out += "\x1b[4h";
  if (m.reverseWraparoundMode) out += on(45);
  if (m.wraparoundMode === false) out += "\x1b[?7l";
  if (m.sendFocusMode) out += on(1004);
  const mouse = { none: 0, x10: 9, vt200: 1000, drag: 1002, any: 1003 }[m.mouseTrackingMode];
  if (mouse) out += on(mouse);
  const encoding = core?.coreMouseService?.activeEncoding;
  if (encoding === "SGR") out += on(1006);
  if (encoding === "SGR_PIXELS") out += on(1016);
  if (core?.coreService?.isCursorHidden) out += "\x1b[?25l";
  return out;
}

/** Everything but the separators of addon-search's own whole-word option */
const WORD_CHAR = "[^ ~!@#$%^&*()+`\\-=[\\]{}|\\\\;:\"',./<>?]";

/** That option gives up on a line whose first hit is inside a word, so whole words are searched as a regular expression */
export function searchPattern(query: string, regex: boolean, wholeWord: boolean): string {
  if (!wholeWord) return query;
  const literal = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return `(?<!${WORD_CHAR})(?:${literal})(?!${WORD_CHAR})`;
}
