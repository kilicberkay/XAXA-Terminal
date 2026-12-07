// TerminalTab/TerminalPane testleri için xterm ve eklentilerinin jsdom sahtesi (jsdom'da canvas yok).
// Kullanım: vi.mock("@xterm/xterm", () => import("./terminal-fakes")) — beş paket de aynı modülle taklit edilir.
import type { ISearchOptions } from "@xterm/addon-search";

const disposable = { dispose() {} };

/** Oluşturulan terminaller, oluşturulma sırasıyla */
export const terms: Terminal[] = [];
/** FitAddon.fit() terminali bu boyuta getirir */
export const fitSize = { cols: 80, rows: 24 };
/** ResizeObserver geri çağrıları: testler boyut değişimini bununla tetikler */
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
  /** Seçili metin (boş: seçim yok) */
  selection = "";
  modes = { bracketedPasteMode: false };
  /** Son pressCtrlShift olayı */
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
  };
  private selectionHandlers: (() => void)[] = [];
  private oscHandlers = new Map<number, (data: string) => boolean>();
  parser = {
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
  open(): void {}
  attachCustomKeyEventHandler(h: (e: KeyboardEvent) => boolean): void {
    this.keyHandler = h;
  }
  onData(h: (d: string) => void) {
    this.dataHandlers.push(h);
    return disposable;
  }
  onBinary(h: (d: string) => void) {
    this.binaryHandlers.push(h);
    return disposable;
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
  // Gerçek xterm gibi satır sonlarını \r yapıp girdi olarak iletir (köşeli yapıştırma kipi taklit edilmez)
  paste(text: string): void {
    this.type(text.replace(/\r?\n/g, "\r"));
  }
  /** Yazma geri çağrıları gerçek xterm gibi sonradan (flushWrites ile) çalışır */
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
  }
  dispose(): void {
    this.disposed = true;
  }

  /** Kullanıcı terminale yazıyormuş gibi */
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
  /** Ctrl+Shift+<code> tuşu; dönüş: xterm'in tuşu işleyip işlemeyeceği */
  pressCtrlShift(code: string): boolean {
    this.lastKey = new KeyboardEvent("keydown", { code, ctrlKey: true, shiftKey: true, cancelable: true });
    return this.keyHandler!(this.lastKey);
  }
  /** Herhangi bir tuş olayını özel tuş işleyicisine verir */
  key(e: KeyboardEvent): boolean {
    return this.keyHandler!(e);
  }
  /** Fare izleme kipi (fare destekli programlar açar) */
  modes = { mouseTrackingMode: "none" };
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
  /** Kullanıcı fareyle metin seçmiş gibi */
  select(text: string): void {
    this.selection = text;
    for (const h of this.selectionHandlers) h();
  }
  /** Kabuktan OSC dizisi gelmiş gibi; işleyici yoksa undefined */
  osc(id: number, data: string): boolean | undefined {
    return this.oscHandlers.get(id)?.(data);
  }
  /** Terminale yazılan her şey metin olarak */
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
  // Gerçek eklenti regex seçeneğinde ifadeyi RegExp ile derler; geçersizse SyntaxError fırlatır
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
  /** Eklentinin sonuç sayacını bildirmesi */
  emitResults(resultIndex: number, resultCount: number): void {
    this.resultsHandler?.({ resultIndex, resultCount });
  }
}

export class WebglAddon {
  activate(): void {}
  onContextLoss() {
    return disposable;
  }
  dispose(): void {}
}

/** Bağlantı tıklaması testte doğrudan handler ile tetiklenir */
export class WebLinksAddon {
  static last: WebLinksAddon | null = null;
  constructor(public handler: (e: MouseEvent, uri: string) => void) {
    WebLinksAddon.last = this;
  }
  activate(): void {}
  dispose(): void {}
}

// jsdom'da olmayan tarayıcı API'leri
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
