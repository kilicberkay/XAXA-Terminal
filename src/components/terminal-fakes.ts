// jsdom fakes of xterm and its addons for TerminalTab/TerminalPane tests (jsdom has no canvas).
// Usage: vi.mock("@xterm/xterm", () => import("./terminal-fakes")) — all five packages are mocked with this module.
import type { ISearchOptions } from "@xterm/addon-search";

const disposable = { dispose() {} };

/** Created terminals, in creation order */
export const terms: Terminal[] = [];
/** FitAddon.fit() resizes the terminal to this size */
export const fitSize = { cols: 80, rows: 24 };
/** ResizeObserver callbacks: tests use these to trigger a resize */
export const resizeCallbacks: (() => void)[] = [];

export function resetFakes(): void {
  terms.length = 0;
  resizeCallbacks.length = 0;
  Object.assign(fitSize, { cols: 80, rows: 24 });
}

export class Terminal {
  cols = 80;
  rows = 24;
  options: Record<string, unknown>;
  writes: (string | Uint8Array)[] = [];
  focusCount = 0;
  disposed = false;
  search?: SearchAddon;
  /** Selected text (empty: no selection) */
  selection = "";
  modes = { bracketedPasteMode: false, mouseTrackingMode: "none" };
  /** Normal screen buffer lines; the cursor sits at the end of the last one */
  lines: {
    text: string;
    wrapped?: boolean;
    cells?: Record<number, { width?: number; chars?: string; urlId?: number }>;
  }[] = [];
  /** OSC 8 link data keyed by urlId for osc8AtCell testing */
  oscLinks = new Map<number, { uri: string }>();
  /** Registered custom link providers */
  linkProviders: Array<{
    provideLinks: (
      bufferLineNumber: number,
      callback: (links: Array<{ range: { start: { x: number; y: number }; end: { x: number; y: number } }; text: string; activate: (e: MouseEvent, text: string) => void }> | undefined) => void,
    ) => void;
  }> = [];
  /** Top line of the viewport (scrollToLine) */
  viewportY = 0;
  /** Buffer shown: "alternate" for a full-screen program */
  bufferType = "normal";
  markers: { line: number; isDisposed: boolean; onDispose: (h: () => void) => typeof disposable }[] = [];
  decorations: { marker: { line: number }; options: Record<string, unknown>; elements: HTMLElement[] }[] = [];
  get buffer() {
    const lines = this.lines;
    const normal = {
      type: this.bufferType,
      length: lines.length,
      viewportY: this.viewportY,
      baseY: 0,
      cursorY: lines.length - 1,
      cursorX: lines.at(-1)?.text.length ?? 0,
      getLine: (i: number) =>
        lines[i] && {
          isWrapped: !!lines[i].wrapped,
          translateToString: (trim = false, start = 0, end?: number) => {
            const text = lines[i].text.slice(start, end);
            return trim ? text.trimEnd() : text;
          },
          getCell: (col0: number) => {
            const custom = lines[i].cells?.[col0];
            if (custom) {
              return {
                getWidth: () => custom.width ?? 1,
                getChars: () => custom.chars ?? "",
                ...(custom.urlId ? { extended: { urlId: custom.urlId } } : {}),
              };
            }
            const ch = lines[i].text[col0] ?? "";
            return { getWidth: () => 1, getChars: () => ch };
          },
        },
    };
    return { normal, active: normal };
  }
  /** A marker on the cursor line (the last line) */
  registerMarker(offset = 0) {
    const marker = { line: this.lines.length - 1 + offset, isDisposed: false, onDispose: () => disposable, dispose: () => void (marker.isDisposed = true) };
    this.markers.push(marker);
    return marker;
  }
  registerDecoration(options: { marker: { line: number } }) {
    const deco = { marker: options.marker, options, elements: [] as HTMLElement[] };
    this.decorations.push(deco);
    return {
      onRender: (h: (el: HTMLElement) => void) => {
        const el = document.createElement("div");
        deco.elements.push(el);
        h(el);
        return disposable;
      },
      dispose: () => {},
    };
  }
  scrollToLine(line: number): void {
    this.viewportY = line;
  }
  scrollToBottom(): void {
    this.viewportY = Math.max(0, this.lines.length - this.rows);
  }
  /** Last pressCtrlShift event */
  lastKey?: KeyboardEvent;
  private keyHandler?: (e: KeyboardEvent) => boolean;
  private dataHandlers: ((d: string) => void)[] = [];
  private binaryHandlers: ((d: string) => void)[] = [];
  private inputHandlers: (() => void)[] = [];
  _core = {
    coreService: {
      onUserInput: (handler: () => void) => {
        this.inputHandlers.push(handler);
        return disposable;
      },
    },
    _oscLinkService: {
      getLinkData: (id: number) => this.oscLinks.get(id),
    },
  };
  /** Handlers run after xterm parsed a write; the fake does not parse, so tests call them */
  writeParsed: (() => void)[] = [];
  onWriteParsed(h: () => void) {
    this.writeParsed.push(h);
    return disposable;
  }
  registerLinkProvider(provider: Terminal["linkProviders"][number]) {
    this.linkProviders.push(provider);
    return disposable;
  }
  private selectionHandlers: (() => void)[] = [];
  private oscHandlers = new Map<number, (data: string) => boolean>();
  private csiHandlers = new Map<string, (params: number[]) => boolean>();
  csi(id: string, ...params: number[]) {
    return this.csiHandlers.get(id)?.(params);
  }
  parser = {
    registerCsiHandler: (id: { prefix?: string; intermediates?: string; final: string }, h: (params: number[]) => boolean) => {
      this.csiHandlers.set((id.prefix ?? "") + (id.intermediates ?? "") + id.final, h);
      return disposable;
    },
    registerOscHandler: (id: number, h: (data: string) => boolean) => {
      this.oscHandlers.set(id, h);
      return disposable;
    },
  };

  constructor(options: Record<string, unknown> = {}) {
    this.options = { ...options };
    terms.push(this);
  }
  loadAddon(addon: { activate(t: Terminal): void }): void {
    addon.activate(this);
  }
  /** Like real xterm: a hidden helper textarea inside a `.xterm` element receives the keyboard input */
  textarea?: HTMLTextAreaElement;
  open(parent?: HTMLElement): void {
    if (!parent) return;
    const el = document.createElement("div");
    el.className = "terminal xterm";
    const screenEl = document.createElement("div");
    screenEl.className = "xterm-screen";
    const ta = document.createElement("textarea");
    ta.className = "xterm-helper-textarea";
    ta.setAttribute("aria-label", "Terminal input");
    el.append(screenEl, ta);
    parent.append(el);
    this.textarea = ta;
  }
  attachCustomKeyEventHandler(h: (e: KeyboardEvent) => boolean): void {
    this.keyHandler = h;
  }
  private wheelHandler?: (e: WheelEvent) => boolean;
  attachCustomWheelEventHandler(h: (e: WheelEvent) => boolean): void {
    this.wheelHandler = h;
  }
  /** Like real xterm in the alternate screen without mouse tracking: a wheel step becomes a cursor key sent as user input */
  wheel(deltaY: number): void {
    if (this.wheelHandler?.(new WheelEvent("wheel", { deltaY })) === false) return;
    this.type(deltaY < 0 ? "\x1b[A" : "\x1b[B");
  }
  onData(h: (d: string) => void) {
    this.dataHandlers.push(h);
    return disposable;
  }
  onBinary(h: (d: string) => void) {
    this.binaryHandlers.push(h);
    return disposable;
  }
  private titleHandlers: ((title: string) => void)[] = [];
  onTitleChange(h: (title: string) => void) {
    this.titleHandlers.push(h);
    return disposable;
  }
  /** As if the program set the window title (OSC 0/2) */
  setTitle(title: string): void {
    for (const h of this.titleHandlers) h(title);
  }
  private resizeHandlers: ((size: { cols: number; rows: number }) => void)[] = [];
  onResize(h: (size: { cols: number; rows: number }) => void) {
    this.resizeHandlers.push(h);
    return disposable;
  }
  /** As if a fit changed the grid size */
  resize(cols: number, rows: number): void {
    Object.assign(this, { cols, rows });
    for (const h of this.resizeHandlers) h({ cols, rows });
  }
  onSelectionChange(h: () => void) {
    this.selectionHandlers.push(h);
    return disposable;
  }
  hasSelection(): boolean {
    return this.selection !== "";
  }
  getSelection(): string {
    return this.selection;
  }
  // Like real xterm, turns line breaks into \r and sends them as input (bracketed paste mode is not emulated)
  paste(text: string): void {
    this.type(text.replace(/\r?\n/g, "\r"));
  }
  /** Write callbacks run later (via flushWrites), like in real xterm */
  pendingWriteCallbacks: (() => void)[] = [];
  write(d: string | Uint8Array, cb?: () => void): void {
    this.writes.push(d);
    if (cb) this.pendingWriteCallbacks.push(cb);
  }
  flushWrites(): void {
    for (const cb of this.pendingWriteCallbacks.splice(0)) cb();
  }
  focus(): void {
    this.focusCount++;
    this.textarea?.focus();
  }
  dispose(): void {
    this.disposed = true;
  }

  /** As if the user typed into the terminal */
  type(d: string): void {
    for (const handle of this.inputHandlers) handle();
    this.reply(d);
  }
  reply(d: string): void {
    for (const h of this.dataHandlers) h(d);
  }
  reportBinary(d: string): void {
    for (const h of this.binaryHandlers) h(d);
  }
  /** Ctrl+Shift+<code> key; returns whether xterm would handle the key */
  pressCtrlShift(code: string): boolean {
    this.lastKey = new KeyboardEvent("keydown", { code, ctrlKey: true, shiftKey: true, cancelable: true });
    return this.keyHandler!(this.lastKey);
  }
  /** Passes any key event to the custom key handler */
  key(e: KeyboardEvent): boolean {
    return this.keyHandler!(e);
  }
  clearCount = 0;
  resetCount = 0;
  selectAll(): void {}
  clearSelection(): void {
    this.selection = "";
  }
  clear(): void {
    this.clearCount++;
  }
  reset(): void {
    this.resetCount++;
  }
  /** As if the user selected text with the mouse */
  select(text: string): void {
    this.selection = text;
    for (const h of this.selectionHandlers) h();
  }
  /** As if the shell sent an OSC sequence; undefined if there is no handler */
  osc(id: number, data: string): boolean | undefined {
    return this.oscHandlers.get(id)?.(data);
  }
  /** Everything written to the terminal, as text */
  text(): string {
    const dec = new TextDecoder();
    return this.writes.map((w) => (typeof w === "string" ? w : dec.decode(w))).join("");
  }
}

export class FitAddon {
  private term?: Terminal;
  activate(t: Terminal): void {
    this.term = t;
  }
  fit(): void {
    Object.assign(this.term!, fitSize);
  }
}

export interface FindCall {
  dir: "next" | "prev";
  query: string;
  opts: ISearchOptions;
}

export class SearchAddon {
  calls: FindCall[] = [];
  clears = 0;
  private resultsHandler?: (e: { resultIndex: number; resultCount: number }) => void;

  activate(t: Terminal): void {
    t.search = this;
  }
  findNext(query: string, opts: ISearchOptions): boolean {
    return this.find("next", query, opts);
  }
  findPrevious(query: string, opts: ISearchOptions): boolean {
    return this.find("prev", query, opts);
  }
  // With the regex option the real addon compiles the query with RegExp; invalid input throws SyntaxError
  private find(dir: FindCall["dir"], query: string, opts: ISearchOptions): boolean {
    if (opts.regex) new RegExp(query);
    this.calls.push({ dir, query, opts: { ...opts } });
    return true;
  }
  clearDecorations(): void {
    this.clears++;
  }
  onDidChangeResults(h: (e: { resultIndex: number; resultCount: number }) => void) {
    this.resultsHandler = h;
    return disposable;
  }
  /** The addon reporting its result counter */
  emitResults(resultIndex: number, resultCount: number): void {
    this.resultsHandler?.({ resultIndex, resultCount });
  }
}

export class WebglAddon {
  activate(): void {}
  onContextLoss(_handler: () => void) {
    return disposable;
  }
  dispose(): void {}
}

// Browser APIs missing from jsdom
globalThis.ResizeObserver = class {
  constructor(cb: () => void) {
    resizeCallbacks.push(cb);
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
} as unknown as typeof ResizeObserver;

if (!("fonts" in document))
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: { load: () => Promise.resolve([]), ready: Promise.resolve() },
  });
