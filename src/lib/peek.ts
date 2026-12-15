// Lightweight terminal tail-buffer reader for live peeking without switching tabs.
import { paneActions } from "./app.svelte";

/** Default number of non-empty trailing lines shown in the peek overlay */
export const PEEK_DEFAULT_LINES = 15;

// Strip CSI / OSC / single-char ANSI escape sequences if present in plain buffer snapshots
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

/** Extracts the last `maxLines` non-empty lines from raw terminal text */
export function extractTailLines(text: string, maxLines = PEEK_DEFAULT_LINES): string[] {
  if (!text || maxLines <= 0) return [];
  const cleaned = text.replace(ANSI_RE, "");
  const rawLines = cleaned.split(/\r?\n/);
  const result: string[] = [];
  for (let i = rawLines.length - 1; i >= 0 && result.length < maxLines; i--) {
    const line = rawLines[i].replace(/\s+$/, "");
    if (line.trim().length > 0) result.push(line);
  }
  return result.reverse();
}

/** Reads the last `maxLines` non-empty lines from a live pane's xterm buffer */
export function paneTailLines(paneId: string, maxLines = PEEK_DEFAULT_LINES): string[] {
  const actions = paneActions.get(paneId);
  if (!actions) return [];
  if (actions.tailLines) return actions.tailLines(maxLines);
  const text = actions.recentText?.();
  return text ? extractTailLines(text, maxLines) : [];
}
