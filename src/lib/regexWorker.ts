// Runs keyword-highlight regex rules off the main thread: a catastrophic regex blocks only this worker,
// which keywordHighlight.ts terminates after REGEX_TIMEOUT_MS.
export interface WorkerScope {
  postMessage(msg: unknown): void;
  addEventListener(type: "message", fn: (e: { data: unknown }) => void): void;
}

/**
 * Worker body. Self-contained (no outer references) so tests can run it in a Node worker thread.
 * Request: { source, flags, texts, cap, max }; reply: [start, end][] per text.
 */
export function regexWorkerMain(scope: WorkerScope): void {
  scope.addEventListener("message", (e) => {
    const { source, flags, texts, cap, max } = e.data as { source: string; flags: string; texts: string[]; cap: number; max: number };
    let re: RegExp | null = null;
    try {
      re = new RegExp(source, flags);
    } catch {
      // invalid patterns are filtered before; reply with no matches
    }
    scope.postMessage(
      texts.map((t) => {
        const spans: [number, number][] = [];
        if (!re) return spans;
        const s = t.slice(0, cap);
        re.lastIndex = 0;
        let m: RegExpExecArray | null;
        for (let n = 0; n < max && (m = re.exec(s)); n++) {
          if (m[0]) spans.push([m.index, m.index + m[0].length]);
          else re.lastIndex++;
        }
        return spans;
      }),
    );
  });
  scope.postMessage("ready");
}

if (typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope !== "undefined") {
  regexWorkerMain(self as unknown as WorkerScope);
}
