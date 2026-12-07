import { ask as askDialog } from "@tauri-apps/plugin-dialog";
import { emit } from "@tauri-apps/api/event";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app, handleSshClosed, handleTermExit, openLocal, openSerial, paneActions, quickConnect, setMultiExec, splitPane } from "../lib/app.svelte";
import { settings, ui } from "../lib/settings.svelte";
import { toasts } from "../lib/toast.svelte";
import TerminalPane from "./TerminalPane.svelte";
import { fitSize, resetFakes, resizeCallbacks, terms, WebLinksAddon } from "./terminal-fakes";
import { clearMocks, expectAccessibleNames, flush, mockApi, type Handler } from "./test-utils";

// settings.svelte.ts yüklenirken matchMedia ister; jsdom'da yok. vi.hoisted içe aktarmalardan önce çalışır.
vi.hoisted(() => {
  window.matchMedia ??= (media: string) =>
    ({ matches: false, media, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
});

vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn(), save: vi.fn(), open: vi.fn() }));
vi.mock("@xterm/xterm", () => import("./terminal-fakes"));
vi.mock("@xterm/addon-fit", () => import("./terminal-fakes"));
vi.mock("@xterm/addon-search", () => import("./terminal-fakes"));
vi.mock("@xterm/addon-webgl", () => import("./terminal-fakes"));
vi.mock("@xterm/addon-web-links", () => import("./terminal-fakes"));

type Output = { onmessage: (b: ArrayBuffer) => void };

const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
const statusText = () => norm(screen.getByRole("status").textContent);
/** Sahte zamanlayıcılarla bekleyen zamanlayıcıları ve promise zincirlerini ilerletir */
async function advance(ms = 0): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(0);
}

async function mountLocal(extra: Record<string, Handler> = {}) {
  const outputs: Output[] = [];
  let n = 0;
  const ipc = mockApi({
    local_open: (a) => {
      outputs.push(a.onData as Output);
      return `t${++n}`;
    },
    ...extra,
  });
  openLocal(null);
  const tab = app.tabs.at(-1)!;
  const pane = tab.panes[0];
  const r = render(TerminalPane, { tab, pane });
  await flush();
  return { ipc, tab, pane, term: terms[0], outputs, ...r };
}

/** Bağlı SSH sekmesi; ilk ssh_connect c1 döner, sonrakiler `later` ile belirlenir */
async function mountSsh(later: Handler) {
  let n = 0;
  const ipc = mockApi({
    ssh_connect: (a) => (++n === 1 ? { status: "connected", connId: "c1" } : later(a)),
    ssh_open_shell: () => "s1",
  });
  quickConnect("root@sunucu");
  await flush();
  const tab = app.tabs.at(-1)!;
  render(TerminalPane, { tab, pane: tab.panes[0] });
  await flush();
  return { ipc, tab, term: terms[0] };
}

const openSearchBar = async (term: (typeof terms)[number]) => {
  expect(term.pressCtrlShift("KeyF")).toBe(false);
  await flush();
  return screen.getByRole("textbox", { name: "Terminalde ara" }) as HTMLInputElement;
};

beforeEach(() => {
  resetFakes();
  app.tabs = [];
  app.order = [];
  app.activeId = null;
  app.connections = {};
  app.multiExec = false;
  toasts.length = 0;
  settings.copyOnSelect = false;
  settings.rightClickPaste = false;
  settings.fontFamily = "";
  settings.terminalScheme = "default";
  settings.confirmMultilinePaste = true;
  settings.ctrlCopyPaste = false;
  settings.fontSize = 13;
  settings.confirmCloseTab = false;
});

afterEach(async () => {
  vi.useRealTimers();
  cleanup();
  await flush(); // kaldırma sırasındaki IPC çağrıları (unlisten, term_close) taklit kaldırılmadan bitsin
  vi.restoreAllMocks();
  clearMocks();
});

describe("TerminalPane — giriş ve çıkış", () => {
  it("terminal açık temada da koyu kalır", async () => {
    settings.theme = "light";
    await waitFor(() => expect(ui.dark).toBe(false));
    const { term } = await mountLocal();
    const theme = () => term.options.theme as { foreground: string };
    expect(theme().foreground).toBe("#e4e4e7");
    expect(document.querySelector(".bg-term-bg")?.classList.contains("dark")).toBe(true);
    // Zemin temayla birlikte yeniden okunur (açıkta bir ton açık, CSS'te)
    const bg = vi.spyOn(CSSStyleDeclaration.prototype, "getPropertyValue");
    settings.theme = "dark";
    await waitFor(() => expect(bg).toHaveBeenCalledWith("--term-bg"));
    expect(theme().foreground).toBe("#e4e4e7");
    bg.mockRestore();
  });

  it("fontFamily ve terminalScheme ayarları terminale canlı uygulanır", async () => {
    const { term } = await mountLocal();
    settings.fontFamily = "JetBrains Mono";
    settings.terminalScheme = "dracula";
    await flush();
    expect(term.options.fontFamily).toBe('"JetBrains Mono", "Geist Mono Variable", ui-monospace, monospace');
    expect((term.options.theme as { background: string }).background).toBe("#282a36");

    settings.terminalScheme = "nord";
    await flush();
    expect((term.options.theme as { background: string }).background).toBe("#2e3440");
  });

  it("yerel kabuk terminal boyutlarıyla açılır; kanal çıktısı terminale yazılır", async () => {
    const { ipc, pane, term, outputs } = await mountLocal();
    expect(ipc.argsOf("local_open")).toEqual([{ shell: null, cwd: null, cols: 80, rows: 24, onData: outputs[0] }]);
    expect(pane.termId).toBe("t1");

    outputs[0].onmessage(new TextEncoder().encode("merhaba dünya").buffer as ArrayBuffer);
    expect(term.writes.at(-1)).toBeInstanceOf(Uint8Array);
    expect(term.text()).toContain("merhaba dünya");
  });

  it("akış denetimi: xterm işledikçe baytlar 128 KiB adımlarla term_ack ile bildirilir", async () => {
    const { ipc, term, outputs } = await mountLocal({ term_ack: () => undefined });
    const chunk = new Uint8Array(64 * 1024).buffer as ArrayBuffer;
    outputs[0].onmessage(chunk);
    outputs[0].onmessage(chunk);
    outputs[0].onmessage(chunk);
    // xterm henüz işlemedi: onay yok
    expect(ipc.argsOf("term_ack")).toEqual([]);
    term.flushWrites();
    // 192 KiB işlendi: 128 KiB'ı geçince bir kez, birikenle birlikte bildirilir
    expect(ipc.argsOf("term_ack")).toEqual([{ termId: "t1", bytes: 128 * 1024 }]);
    outputs[0].onmessage(chunk);
    term.flushWrites();
    expect(ipc.argsOf("term_ack")).toEqual([
      { termId: "t1", bytes: 128 * 1024 },
      { termId: "t1", bytes: 128 * 1024 },
    ]);
  });

  it("local_open çözülmeden önce gelen ilk çıktı termId atanınca yazılır (DA1 yanıtı kaybolmaz)", async () => {
    let resolveOpen!: (id: string) => void;
    let out!: Output;
    const ipc = mockApi({
      local_open: (a) => {
        out = a.onData as Output;
        return new Promise<string>((r) => {
          resolveOpen = r;
        });
      },
    });
    openLocal(null);
    const tab = app.tabs.at(-1)!;
    const pane = tab.panes[0];
    render(TerminalPane, { tab, pane });
    await flush();

    const term = terms[0];
    // xterm'in DA1 sorgusuna (\x1b[0c) write sırasında anında onData ile yanıt vermesini taklit et
    const origWrite = term.write.bind(term);
    term.write = (data: string | Uint8Array) => {
      origWrite(data);
      const s = typeof data === "string" ? data : new TextDecoder().decode(data);
      if (s.includes("\x1b[0c")) term.type("\x1b[?1;2c");
    };

    // Kabuk, local_open promise'i çözülmeden önce DA1 sorgusu gönderiyor
    out.onmessage(new TextEncoder().encode("\x1b[0c").buffer as ArrayBuffer);
    expect(pane.termId).toBeNull();
    expect(term.writes).toHaveLength(0);
    expect(ipc.called("term_write")).toBe(false);

    // local_open çözülünce tamponlanan veri yazılır ve DA1 yanıtı doğru termId ile iletilir
    resolveOpen("t-early");
    await flush();
    expect(pane.termId).toBe("t-early");
    expect(term.text()).toContain("\x1b[0c");
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "t-early", data: "\x1b[?1;2c" }]);
  });

  it("klavye girdisi term_write ile bu terminale gönderilir", async () => {
    const { ipc, term } = await mountLocal();
    term.type("ls -la\r");
    await flush();
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "t1", data: "ls -la\r" }]);
  });

  it("ham fare raporunun baytlarını yalnızca kaynak terminale gönderir", async () => {
    const { ipc, term } = await mountLocal();
    const source = app.tabs.at(-1)!;
    openLocal(null);
    const peer = app.tabs.at(-1)!.panes[0];
    peer.termId = "t2";
    app.activeId = source.id;
    setMultiExec(true);
    peer.joined = true;

    term.reportBinary(String.fromCharCode(0x7f, 0x9d, 0xff));
    await flush();

    expect(ipc.argsOf("term_write_raw")).toEqual([{ termId: "t1", data: [0x7f, 0x9d, 0xff] }]);
    expect(ipc.called("term_write")).toBe(false);
  });

  it("kullanıcı girdisini gruba, otomatik yanıtı kaynak terminale gönderir", async () => {
    const { ipc, term } = await mountLocal();
    const sourceTab = app.tabs.at(-1)!;
    openLocal(null);
    const peer = app.tabs.at(-1)!.panes[0];
    peer.termId = "t2";
    app.activeId = sourceTab.id;
    setMultiExec(true);
    peer.joined = true;

    term.reply("yanıt");
    term.type("girdi");
    await flush();

    expect(ipc.argsOf("term_write")).toEqual([
      { termId: "t1", data: "yanıt" },
      { termId: "t1", data: "girdi" },
      { termId: "t2", data: "girdi" },
    ]);
  });

  it("boyut değişince (60 ms sonra) term_resize gönderilir; aynı boyut tekrar gönderilmez", async () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
    const { ipc } = await mountLocal();
    expect(ipc.called("term_resize")).toBe(false);

    vi.useFakeTimers();
    Object.assign(fitSize, { cols: 120, rows: 40 });
    resizeCallbacks.forEach((cb) => cb());
    await advance(59);
    expect(ipc.called("term_resize")).toBe(false);
    await advance(1);
    expect(ipc.argsOf("term_resize")).toEqual([{ termId: "t1", cols: 120, rows: 40 }]);

    resizeCallbacks.forEach((cb) => cb());
    await advance(100);
    expect(ipc.argsOf("term_resize")).toHaveLength(1);
  });

  it("terminal açılırken değişen boyutu açılıştan sonra PTY'ye gönderir", async () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
    let resolveOpen!: (id: string) => void;
    const opening = new Promise<string>((resolve) => { resolveOpen = resolve; });
    const { ipc, term } = await mountLocal({ local_open: () => opening });
    expect(ipc.argsOf("local_open")).toEqual([expect.objectContaining({ cols: 80, rows: 24 })]);

    vi.useFakeTimers();
    Object.assign(fitSize, { cols: 120, rows: 40 });
    resizeCallbacks.forEach((cb) => cb());
    await advance(60);
    expect(term.cols).toBe(120);
    expect(ipc.called("term_resize")).toBe(false);

    resolveOpen("t1");
    await advance(60);
    expect(ipc.argsOf("term_resize")).toEqual([{ termId: "t1", cols: 120, rows: 40 }]);
  });

  it("SSH sekmesinde kabuk bağlantı üzerinde ssh_open_shell ile açılır", async () => {
    const { ipc, tab } = await mountSsh(() => undefined);
    expect(ipc.argsOf("ssh_open_shell")).toEqual([{ connId: "c1", cols: 80, rows: 24, onData: expect.anything() }]);
    expect(tab.panes[0].termId).toBe("s1");
  });

  it("profilin başlangıç komutu açılan SSH kabuğuna yazılır", async () => {
    const ipc = mockApi({ ssh_connect: () => ({ status: "connected", connId: "c1" }), ssh_open_shell: () => "s1" });
    app.profiles = [
      {
        id: "p1",
        name: "web",
        group: null,
        host: "web",
        port: 22,
        username: "root",
        auth: "password",
        keyPath: null,
        jumpProfileId: null,
        startupCommand: "cd /srv && tmux attach",
        hasSecret: false,
      },
    ];
    quickConnect("root@web");
    await flush();
    const tab = app.tabs.at(-1)!;
    tab.req!.profileId = "p1";
    render(TerminalPane, { tab, pane: tab.panes[0] });
    await flush();
    expect(ipc.argsOf("term_write")).toContainEqual({ termId: "s1", data: "cd /srv && tmux attach\r" });
    app.profiles = [];
  });

  it("seri port sekmesi serial_open ile aygıtı ve hızı açar", async () => {
    const ipc = mockApi({ serial_open: () => "ser1" });
    openSerial("/dev/ttyUSB0", 9600);
    const tab = app.tabs.at(-1)!;
    expect(tab.title).toBe("ttyUSB0 @ 9600");
    render(TerminalPane, { tab, pane: tab.panes[0] });
    await flush();
    expect(ipc.argsOf("serial_open")).toEqual([{ port: "/dev/ttyUSB0", baud: 9600, onData: expect.anything() }]);
    expect(tab.panes[0].termId).toBe("ser1");
  });

  it("bağlantı yalnızca Ctrl/Cmd+tıkla tarayıcıda açılır", async () => {
    const { ipc } = await mountLocal({ open_external_url: () => undefined });
    const links = WebLinksAddon.last!;
    links.handler(new MouseEvent("click"), "https://example.com");
    links.handler(new MouseEvent("click", { ctrlKey: true }), "https://example.com");
    await flush();
    expect(ipc.argsOf("open_external_url")).toEqual([{ url: "https://example.com" }]);
  });

  it("kabuk açılamazsa hata terminale yazılır ve bölme sonlanmış görünür", async () => {
    const { pane, term } = await mountLocal({ local_open: () => Promise.reject("kabuk bulunamadı") });
    expect(term.text()).toContain("kabuk bulunamadı");
    expect(pane.exited).toBe(true);
    expect(statusText()).toContain("Oturum sonlandı");
  });

  it("kaldırılınca terminal kapatılır ve xterm atılır", async () => {
    const { ipc, term, unmount } = await mountLocal();
    unmount();
    await flush();
    expect(ipc.argsOf("term_close")).toEqual([{ termId: "t1" }]);
    expect(term.disposed).toBe(true);
  });
});

describe("TerminalPane — arama", () => {
  it("Ctrl+Shift+F arama çubuğunu açar; başka kısayollar xterm'e bırakılır", async () => {
    const { term } = await mountLocal();
    expect(screen.queryByRole("search")).toBeNull();
    expect(term.pressCtrlShift("KeyX")).toBe(true);
    await openSearchBar(term);
    expect(screen.getByRole("search")).toBeTruthy();
  });

  it("yazarken artımlı arar; Enter sonraki, Shift+Enter önceki eşleşmeyi bulur", async () => {
    const { term } = await mountLocal();
    const input = await openSearchBar(term);
    const search = term.search!;

    await fireEvent.input(input, { target: { value: "hata" } });
    const base = { caseSensitive: false, wholeWord: false, regex: false, decorations: expect.any(Object) };
    expect(search.calls.at(-1)).toEqual({ dir: "next", query: "hata", opts: { ...base, incremental: true } });

    await fireEvent.keyDown(input, { key: "Enter" });
    expect(search.calls.at(-1)).toEqual({ dir: "next", query: "hata", opts: { ...base, incremental: false } });

    await fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(search.calls.at(-1)).toEqual({ dir: "prev", query: "hata", opts: { ...base, incremental: false } });

    await fireEvent.click(screen.getByRole("button", { name: "Önceki eşleşme" }));
    expect(search.calls.at(-1)?.dir).toBe("prev");
    await fireEvent.click(screen.getByRole("button", { name: "Sonraki eşleşme" }));
    expect(search.calls.at(-1)?.dir).toBe("next");
  });

  it("sonuç sayacı eklentinin bildirdiği eşleşmeyi gösterir; boş sorgu vurguları temizler", async () => {
    const { term } = await mountLocal();
    const input = await openSearchBar(term);
    const search = term.search!;
    await fireEvent.input(input, { target: { value: "x" } });
    search.emitResults(1, 3);
    await flush();
    expect(screen.getByText("2/3")).toBeTruthy();
    search.emitResults(0, 0);
    await flush();
    expect(screen.getByText("0/0")).toBeTruthy();

    const calls = search.calls.length;
    const clears = search.clears;
    await fireEvent.input(input, { target: { value: "" } });
    expect(search.calls).toHaveLength(calls);
    expect(search.clears).toBe(clears + 1);
    expect(screen.queryByText("0/0")).toBeNull();
  });

  it("seçenek düğmeleri basılı durumunu değiştirir ve seçenekler eklentiye iletilir", async () => {
    const { term } = await mountLocal();
    const input = await openSearchBar(term);
    const search = term.search!;
    await fireEvent.input(input, { target: { value: "kelime" } });

    const toggles = [
      ["Büyük/küçük harf duyarlı", "caseSensitive"],
      ["Tam kelime", "wholeWord"],
      ["Düzenli ifade", "regex"],
    ] as const;
    for (const [name, opt] of toggles) {
      const btn = screen.getByRole("button", { name });
      expect(btn.getAttribute("aria-pressed")).toBe("false");
      const clears = search.clears;
      await fireEvent.click(btn);
      expect(btn.getAttribute("aria-pressed")).toBe("true");
      // Eklenti seçenek değişimini algılamadığı için önbellek temizlenip yeniden aranır
      expect(search.clears).toBe(clears + 1);
      expect(search.calls.at(-1)?.opts[opt]).toBe(true);
    }
    expect(search.calls.at(-1)?.opts).toMatchObject({ caseSensitive: true, wholeWord: true, regex: true, incremental: true });

    await fireEvent.keyDown(input, { key: "Enter" });
    expect(search.calls.at(-1)?.opts).toMatchObject({ caseSensitive: true, wholeWord: true, regex: true, incremental: false });
  });

  it("geçersiz düzenli ifade hata durumu gösterir ve vurguları temizler; düzeltilince hata kalkar", async () => {
    const { term } = await mountLocal();
    const input = await openSearchBar(term);
    const search = term.search!;
    await fireEvent.click(screen.getByRole("button", { name: "Düzenli ifade" }));

    const calls = search.calls.length;
    const clears = search.clears;
    await fireEvent.input(input, { target: { value: "(abc" } });
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("hata")).toBeTruthy();
    expect(search.calls).toHaveLength(calls);
    expect(search.clears).toBe(clears + 1);

    await fireEvent.keyDown(input, { key: "Enter" });
    expect(input.getAttribute("aria-invalid")).toBe("true");

    await fireEvent.input(input, { target: { value: "(abc)" } });
    expect(input.getAttribute("aria-invalid")).toBe("false");
    expect(screen.queryByText("hata")).toBeNull();
    expect(search.calls.at(-1)).toMatchObject({ query: "(abc)", opts: { regex: true } });
  });

  it("Esc aramayı kapatır, vurguları temizler ve odağı terminale verir", async () => {
    const { term } = await mountLocal();
    const input = await openSearchBar(term);
    await fireEvent.input(input, { target: { value: "a" } });
    const clears = term.search!.clears;
    const focus = term.focusCount;

    await fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("search")).toBeNull();
    expect(term.search!.clears).toBe(clears + 1);
    expect(term.focusCount).toBe(focus + 1);
  });

  it("Kapat düğmesi de aramayı kapatır; yeniden açılınca önceki sorgu korunur", async () => {
    const { term } = await mountLocal();
    const input = await openSearchBar(term);
    await fireEvent.input(input, { target: { value: "ssh" } });
    await fireEvent.click(screen.getByRole("button", { name: "Aramayı kapat" }));
    expect(screen.queryByRole("search")).toBeNull();
    expect((await openSearchBar(term)).value).toBe("ssh");
  });

  it("arama açılırken seçili metin sorguya doldurulur; F3 / Shift+F3 sonraki/önceki eşleşmeye gider", async () => {
    const { term } = await mountLocal();
    term.selection = "nginx";
    const input = await openSearchBar(term);
    expect(input.value).toBe("nginx");
    const search = term.search!;

    await fireEvent.keyDown(input, { key: "F3" });
    expect(search.calls.at(-1)?.dir).toBe("next");
    await fireEvent.keyDown(input, { key: "F3", shiftKey: true });
    expect(search.calls.at(-1)?.dir).toBe("prev");
  });
});

describe("TerminalPane — oturum sonu", () => {
  it("term-exit sonrası çıkış kodu yazılır, durum gösterilir; Yeniden başlat bölmeyi sıfırlar", async () => {
    const { pane, term } = await mountLocal();
    expect(screen.queryByRole("status")).toBeNull();

    handleTermExit({ termId: "t1", code: 130 });
    await flush();
    expect(term.text()).toContain("[oturum sonlandı: kod 130]");
    expect(statusText()).toContain("Oturum sonlandı");
    expect(pane.termId).toBeNull();

    await fireEvent.click(screen.getByRole("button", { name: "Yeniden başlat" }));
    expect(pane.exited).toBe(false);
    expect(pane.key).toBe(1);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("sonlanan bölmede R yeniden başlatır ve ipucu gösterilir; çalışırken R kabuğa gider", async () => {
    const { ipc, pane, term, outputs } = await mountLocal();
    const r = () => new KeyboardEvent("keydown", { key: "r", code: "KeyR", cancelable: true });
    expect(term.key(r())).toBe(true);

    handleTermExit({ termId: "t1", code: 0 });
    await flush();
    expect(statusText()).toContain("Yeniden başlatmak için Enter veya R");
    // Ctrl+R gibi değiştiricili tuşlar yeniden başlatmaz
    expect(term.key(new KeyboardEvent("keydown", { key: "r", code: "KeyR", ctrlKey: true }))).toBe(true);
    const ev = r();
    expect(term.key(ev)).toBe(false);
    expect(ev.defaultPrevented).toBe(true);
    await flush();
    expect(ipc.argsOf("local_open")).toHaveLength(2);
    expect(pane.termId).toBe("t2");
    // Aynı xterm kullanılır; ayraç yazılır
    expect(terms).toHaveLength(1);
    expect(term.text()).toContain("── yeniden başlatıldı ──");
    expect(ipc.argsOf("term_close")).toEqual([{ termId: "t1" }]);
    // Eski kabuğun geç gelen çıktısı yeni oturuma karışmaz
    outputs[0].onmessage(new TextEncoder().encode("ESKI").buffer as ArrayBuffer);
    outputs[1].onmessage(new TextEncoder().encode("YENI").buffer as ArrayBuffer);
    expect(term.text()).not.toContain("ESKI");
    expect(term.text()).toContain("YENI");
  });

  it("kayıt sürerken terminal kapanırsa kayıt durdurulur", async () => {
    const { ipc, pane } = await mountLocal();
    pane.logging = true;
    handleTermExit({ termId: "t1", code: 0 });
    await flush();
    expect(pane.logging).toBe(false);
    expect(ipc.argsOf("session_log_stop")).toEqual([{ termId: "t1" }]);
  });
});

describe("TerminalPane — yeniden bağlanma", () => {
  it("bağlantı koptuğunda geri sayımla bekler, sonra yeniden bağlanır", async () => {
    const { ipc, tab } = await mountSsh(() => ({ status: "connected", connId: "c2" }));
    vi.useFakeTimers();
    handleSshClosed({ connId: "c1", reason: "zaman aşımı" });
    await advance();
    expect(statusText()).toBe("Yeniden bağlanıyor… (deneme 1/6, 2 sn)");
    expect(screen.getByRole("button", { name: "Şimdi dene" }).hasAttribute("disabled")).toBe(false);

    await advance(1000);
    expect(statusText()).toBe("Yeniden bağlanıyor… (deneme 1/6, 1 sn)");
    expect(ipc.argsOf("ssh_connect")).toHaveLength(1);

    await advance(1000);
    expect(ipc.argsOf("ssh_connect")).toHaveLength(2);
    // Sessiz deneme: gizli bilgi gönderilmez
    expect(ipc.argsOf("ssh_connect")[1]).toMatchObject({ req: { host: "sunucu", username: "root", secret: null } });
    expect(tab.reconnect).toBeNull();
    expect(tab.connId).toBe("c2");
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("Şimdi dene beklemeyi atlar; deneme sürerken düğme devre dışıdır", async () => {
    let resolve!: (v: unknown) => void;
    const { ipc } = await mountSsh(() => new Promise((r) => (resolve = r)));
    vi.useFakeTimers();
    handleSshClosed({ connId: "c1", reason: "eof" });
    await advance();

    await fireEvent.click(screen.getByRole("button", { name: "Şimdi dene" }));
    await advance();
    expect(ipc.argsOf("ssh_connect")).toHaveLength(2);
    expect(statusText()).toBe("Yeniden bağlanıyor… (deneme 1/6)");
    expect(screen.getByRole("button", { name: "Şimdi dene" }).hasAttribute("disabled")).toBe(true);

    resolve({ status: "connected", connId: "c2" });
    await advance();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("denemeler tükenince 'Bağlantı koptu' gösterilir; Yeniden bağlan elle bağlanır", async () => {
    let fail = true;
    let resolve!: (v: unknown) => void;
    const { ipc, tab } = await mountSsh(() =>
      fail ? Promise.reject("ağ hatası") : new Promise((r) => (resolve = r)),
    );
    vi.useFakeTimers();
    handleSshClosed({ connId: "c1", reason: "eof" });
    await advance(2000);
    expect(statusText()).toBe("Yeniden bağlanıyor… (deneme 2/6, 5 sn)");

    await advance(5000 + 10000 + 20000 + 30000 + 30000);
    expect(ipc.argsOf("ssh_connect")).toHaveLength(1 + 6);
    expect(tab.reconnect).toBeNull();
    expect(statusText()).toContain("Bağlantı koptu");

    fail = false;
    await fireEvent.click(screen.getByRole("button", { name: "Yeniden bağlan" }));
    await advance();
    expect(screen.getByText("Yeniden bağlanıyor…")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();

    resolve({ status: "connected", connId: "c9" });
    await advance();
    expect(tab.connId).toBe("c9");
    expect(screen.queryByText("Yeniden bağlanıyor…")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("İptal yeniden bağlanmayı durdurur", async () => {
    const { ipc, tab } = await mountSsh(() => ({ status: "connected", connId: "c2" }));
    vi.useFakeTimers();
    handleSshClosed({ connId: "c1", reason: "eof" });
    await advance();
    await fireEvent.click(screen.getByRole("button", { name: "İptal" }));
    await advance(60_000);
    expect(ipc.argsOf("ssh_connect")).toHaveLength(1);
    expect(tab.reconnect).toBeNull();
    expect(statusText()).toContain("Bağlantı koptu");
  });

  it("ağ yokken 'Ağ bekleniyor' gösterilir; ağ gelince denenir", async () => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const { ipc } = await mountSsh(() => ({ status: "connected", connId: "c2" }));
    vi.useFakeTimers();
    handleSshClosed({ connId: "c1", reason: "eof" });
    await advance(2000);
    expect(statusText()).toBe("Ağ bekleniyor… (deneme 1/6)");
    expect(screen.getByRole("button", { name: "Şimdi dene" }).hasAttribute("disabled")).toBe(true);
    expect(ipc.argsOf("ssh_connect")).toHaveLength(1);

    online.mockReturnValue(true);
    window.dispatchEvent(new Event("online"));
    await advance();
    expect(ipc.argsOf("ssh_connect")).toHaveLength(2);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("kullanıcı kapattıysa (reason null) yeniden bağlanmaz", async () => {
    const { ipc, tab } = await mountSsh(() => ({ status: "connected", connId: "c2" }));
    vi.useFakeTimers();
    handleSshClosed({ connId: "c1", reason: null });
    await advance(10_000);
    expect(tab.reconnect).toBeNull();
    expect(ipc.argsOf("ssh_connect")).toHaveLength(1);
    expect(statusText()).toContain("Bağlantı koptu");
  });
});

describe("TerminalPane — başlık, kayıt ve çoklu komut", () => {
  it("tek bölmede başlık yok; çoklu komutta 'Çoklu' kutusu katılımı değiştirir", async () => {
    const { pane } = await mountLocal();
    expect(screen.queryByRole("button", { name: "Bölmeyi kapat" })).toBeNull();

    setMultiExec(true);
    await flush();
    const box = screen.getByRole("checkbox", { name: "Çoklu" }) as HTMLInputElement;
    expect(box.checked).toBe(true);
    await fireEvent.click(box);
    expect(pane.joined).toBe(false);
  });

  it("kayıt rozeti görünür; başlıktaki durdur düğmesi session_log_stop çağırır", async () => {
    const { ipc, pane } = await mountLocal();
    pane.logging = true;
    await flush();
    expect(screen.getByText("Kayıt")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Oturum kaydını durdur" }));
    await flush();
    expect(ipc.argsOf("session_log_stop")).toEqual([{ termId: "t1" }]);
    expect(screen.queryByText("Kayıt")).toBeNull();
  });

  it("session-log-error olayı yalnızca bu terminalin kaydını bitirir ve hata bildirir", async () => {
    const { pane } = await mountLocal();
    pane.logging = true;
    await emit("session-log-error", { termId: "başka", message: "x" });
    await flush();
    expect(pane.logging).toBe(true);

    await emit("session-log-error", { termId: "t1", message: "Disk dolu" });
    await flush();
    expect(pane.logging).toBe(false);
    expect(screen.queryByText("Kayıt")).toBeNull();
    expect(toasts.map((t) => [t.kind, t.message])).toContainEqual(["error", "Disk dolu"]);
  });

  it("erişilebilirlik: başlık, arama çubuğu ve sonlanma durumu adlandırılmış", async () => {
    const { pane, term, container } = await mountLocal();
    setMultiExec(true);
    pane.logging = true;
    await openSearchBar(term);
    handleTermExit({ termId: "t1", code: 1 });
    await flush();
    expect(screen.getByRole("button", { name: "Yeniden başlat" })).toBeTruthy();
    expectAccessibleNames(container);
  });
});

describe("TerminalPane — pano", () => {
  let clipboard: { writeText: ReturnType<typeof vi.fn>; readText: ReturnType<typeof vi.fn> };
  beforeEach(() => {
    clipboard = { writeText: vi.fn(() => Promise.resolve()), readText: vi.fn(() => Promise.resolve("")) };
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboard });
  });
  const errorToasts = () => toasts.filter((t) => t.kind === "error").map((t) => t.message);

  it("Ctrl+Shift+C seçimi panoya kopyalar; seçim yoksa panoya dokunmaz", async () => {
    const { term } = await mountLocal();
    expect(term.pressCtrlShift("KeyC")).toBe(false);
    expect(term.lastKey!.defaultPrevented).toBe(true);
    expect(clipboard.writeText).not.toHaveBeenCalled();

    term.selection = "seçili metin";
    term.pressCtrlShift("KeyC");
    expect(clipboard.writeText).toHaveBeenCalledWith("seçili metin");
  });

  it("kopyalama hatası bildirilir", async () => {
    clipboard.writeText.mockRejectedValue(new Error("izin yok"));
    const { term } = await mountLocal();
    term.selection = "x";
    term.pressCtrlShift("KeyC");
    await flush();
    expect(errorToasts()).toEqual(["Panoya kopyalanamadı: izin yok"]);
  });

  it("Ctrl+Shift+V panodaki metni term_write ile yapıştırır ve terminali odaklar (onay kapalıyken)", async () => {
    settings.confirmMultilinePaste = false;
    clipboard.readText.mockResolvedValue("echo 1\necho 2");
    const { ipc, term } = await mountLocal();
    const focus = term.focusCount;
    expect(term.pressCtrlShift("KeyV")).toBe(false);
    // Tarayıcının kendi yapıştırması ikinci kez yazmasın
    expect(term.lastKey!.defaultPrevented).toBe(true);
    await flush();
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "t1", data: "echo 1\recho 2" }]);
    expect(term.focusCount).toBe(focus + 1);
  });

  it("çok satırlı yapıştırma onayı açıkken onay çubuğu gösterir; Yapıştır veya İptal çalışır", async () => {
    settings.confirmMultilinePaste = true;
    clipboard.readText.mockResolvedValue("echo 1\necho 2");
    const { ipc, term } = await mountLocal();
    term.pressCtrlShift("KeyV");
    await flush();
    expect(ipc.called("term_write")).toBe(false);
    const dialog = screen.getByRole("alertdialog");
    expect(dialog.textContent).toContain("2");
    expect(dialog.textContent).toContain("echo 1");

    await fireEvent.click(screen.getByRole("button", { name: "İptal" }));
    await flush();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(ipc.called("term_write")).toBe(false);

    term.pressCtrlShift("KeyV");
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "Yapıştır" }));
    await flush();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "t1", data: "echo 1\recho 2" }]);
  });

  it("program bracketed paste açtıysa çok satırlı metin onaysız yapıştırılır", async () => {
    settings.confirmMultilinePaste = true;
    clipboard.readText.mockResolvedValue("echo 1\necho 2");
    const { ipc, term } = await mountLocal();
    term.modes.bracketedPasteMode = true;
    term.pressCtrlShift("KeyV");
    await flush();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "t1", data: "echo 1\recho 2" }]);
  });

  it("yerel paste olayı (Shift+Insert, orta tık) da çok satırlı onaydan geçer; tek satır xterm'e bırakılır", async () => {
    settings.confirmMultilinePaste = true;
    const { ipc, container } = await mountLocal();
    const host = container.querySelector('[role="presentation"][dir="ltr"]')!;
    const pasteEvent = (text: string) => {
      const ev = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "clipboardData", { value: { getData: () => text } });
      host.dispatchEvent(ev);
      return ev;
    };
    expect(pasteEvent("ls").defaultPrevented).toBe(false);
    expect(pasteEvent("rm a\nrm b").defaultPrevented).toBe(true);
    await flush();
    expect(screen.getByRole("alertdialog").textContent).toContain("rm a");
    expect(ipc.called("term_write")).toBe(false);
  });

  it("sağ tık menü açar; seçim varsa Kopyala çıkar, öğeler çalışır", async () => {
    clipboard.readText.mockResolvedValue("pwd");
    const { ipc, container, term } = await mountLocal();
    const host = container.querySelector('[role="presentation"]')!;
    expect(await fireEvent.contextMenu(host)).toBe(false);
    const labels = () => screen.queryAllByRole("menuitem").map((b) => b.textContent?.trim());
    expect(labels()).toEqual(["Yapıştır", "Tümünü seç", "Bul…", "Temizle", "Terminali sıfırla", "Yan yana böl", "Alt alta böl", "Bu bölmede aç…"]);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Yapıştır" }));
    await flush();
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "t1", data: "pwd" }]);
    expect(screen.queryByRole("menu")).toBeNull();

    term.selection = "seçili";
    await fireEvent.contextMenu(host);
    expect(labels()[0]).toBe("Kopyala");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Kopyala" }));
    expect(clipboard.writeText).toHaveBeenCalledWith("seçili");

    await fireEvent.contextMenu(host);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Yan yana böl" }));
    await flush();
    expect(app.tabs[0].panes).toHaveLength(2);
  });

  it("Shift+F10 menüyü klavyeyle açar, Esc kapatır", async () => {
    const { term } = await mountLocal();
    const ev = new KeyboardEvent("keydown", { key: "F10", shiftKey: true, cancelable: true });
    expect(term.key(ev)).toBe(false);
    await flush();
    const menu = screen.getByRole("menu");
    await fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("sağ tıkla yapıştır ayarı açıkken sağ tık panodan yapıştırır; boş pano bir şey yazmaz", async () => {
    settings.rightClickPaste = true;
    clipboard.readText.mockResolvedValue("ls");
    const { ipc, container } = await mountLocal();
    const host = container.querySelector('[role="presentation"]')!;
    expect(await fireEvent.contextMenu(host)).toBe(false);
    await flush();
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "t1", data: "ls" }]);

    clipboard.readText.mockResolvedValue("");
    await fireEvent.contextMenu(host);
    await flush();
    expect(ipc.argsOf("term_write")).toHaveLength(1);
    expect(screen.queryByRole("menu")).toBeNull();

    // Shift+Sağ tık rightClickPaste açıkken bile menüyü açar
    await fireEvent.contextMenu(host, { shiftKey: true });
    expect(screen.getByRole("menu")).toBeTruthy();
  });

  it("panodan okuma hatası bildirilir", async () => {
    clipboard.readText.mockRejectedValue("erişim reddedildi");
    const { ipc, term } = await mountLocal();
    term.pressCtrlShift("KeyV");
    await flush();
    expect(ipc.called("term_write")).toBe(false);
    expect(errorToasts()).toEqual(["Panodan okunamadı: erişim reddedildi"]);
  });

  it("seçince kopyala ayarı açıkken seçim panoya kopyalanır, kapalıyken kopyalanmaz", async () => {
    const { term } = await mountLocal();
    vi.useFakeTimers();
    term.select("kapalı");
    await advance(150);
    expect(clipboard.writeText).not.toHaveBeenCalled();

    settings.copyOnSelect = true;
    term.select("açık");
    // Seçim 120 ms durulduktan sonra kopyalanır
    await advance(119);
    expect(clipboard.writeText).not.toHaveBeenCalled();
    await advance(1);
    expect(clipboard.writeText).toHaveBeenCalledWith("açık");
    // Seçim kaldırıldığında boş metin kopyalanmaz
    term.select("");
    await advance(150);
    expect(clipboard.writeText).toHaveBeenCalledTimes(1);
  });

  const ctrl = (code: string) => new KeyboardEvent("keydown", { code, key: code.slice(3).toLowerCase(), ctrlKey: true, cancelable: true });

  it("Windows tarzı: seçim varken Ctrl+C kopyalar ve seçimi kaldırır, yoksa ^C kabuğa gider; Ctrl+V yapıştırır", async () => {
    settings.ctrlCopyPaste = true;
    clipboard.readText.mockResolvedValue("ls");
    const { ipc, term } = await mountLocal();
    expect(term.key(ctrl("KeyC"))).toBe(true); // seçim yok: xterm ^C gönderir
    term.selection = "seçili";
    const ev = ctrl("KeyC");
    expect(term.key(ev)).toBe(false);
    expect(ev.defaultPrevented).toBe(true);
    expect(clipboard.writeText).toHaveBeenCalledWith("seçili");
    expect(term.hasSelection()).toBe(false);

    expect(term.key(ctrl("KeyV"))).toBe(false);
    await flush();
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "t1", data: "ls" }]);
  });

  it("Windows tarzı kopyalama kapalıyken Ctrl+C / Ctrl+V xterm'e bırakılır", async () => {
    const { term } = await mountLocal();
    term.selection = "seçili";
    expect(term.key(ctrl("KeyC"))).toBe(true);
    expect(term.key(ctrl("KeyV"))).toBe(true);
    expect(clipboard.writeText).not.toHaveBeenCalled();
    expect(clipboard.readText).not.toHaveBeenCalled();
  });

  it("Linux'ta orta tık yerel paste olayına bırakılır (çift yapıştırma yok)", async () => {
    clipboard.readText.mockResolvedValue("pwd");
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (X11; Linux x86_64)");
    const { container } = await mountLocal();
    const host = container.querySelector('[role="presentation"]')!;
    await fireEvent(host, new MouseEvent("auxclick", { button: 1, bubbles: true }));
    await flush();
    expect(clipboard.readText).not.toHaveBeenCalled();
  });

  it("orta tık panodan yapıştırır (Windows); fare izleyen programda yapıştırmaz", async () => {
    clipboard.readText.mockResolvedValue("pwd");
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
    const { ipc, term, container } = await mountLocal();
    const host = container.querySelector('[role="presentation"]')!;
    await fireEvent(host, new MouseEvent("auxclick", { button: 1, bubbles: true }));
    await flush();
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "t1", data: "pwd" }]);

    term.modes.mouseTrackingMode = "vt200";
    await fireEvent(host, new MouseEvent("auxclick", { button: 1, bubbles: true }));
    await flush();
    expect(ipc.argsOf("term_write")).toHaveLength(1);
  });
});

describe("TerminalPane — yazı boyutu ve bölme işlemleri", () => {
  it("Ctrl+tekerlek yazı boyutunu değiştirir ve sayfa yakınlaşmasını engeller; düz tekerlek dokunulmaz", async () => {
    const { container, term } = await mountLocal();
    const host = container.querySelector('[role="presentation"]')!;
    const wheel = (deltaY: number, ctrlKey: boolean) => {
      const ev = new WheelEvent("wheel", { deltaY, ctrlKey, bubbles: true, cancelable: true });
      host.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    expect(wheel(-100, true)).toBe(true);
    expect(settings.fontSize).toBe(14);
    wheel(100, true);
    wheel(100, true);
    expect(settings.fontSize).toBe(12);
    expect(wheel(100, false)).toBe(false);
    expect(settings.fontSize).toBe(12);
    await flush();
    expect(term.options.fontSize).toBe(12);
  });

  it("komut paleti için temizle/sıfırla işlemleri kaydedilir, kaldırılınca silinir", async () => {
    const { pane, term, unmount } = await mountLocal();
    paneActions.get(pane.id)!.clear();
    paneActions.get(pane.id)!.reset();
    expect([term.clearCount, term.resetCount]).toEqual([1, 1]);
    unmount();
    expect(paneActions.has(pane.id)).toBe(false);
  });

  it("bölme kapatma: ayar açıksa canlı bölme için onay istenir, reddedilirse kapanmaz", async () => {
    settings.confirmCloseTab = true;
    const ask = vi.mocked(askDialog).mockResolvedValue(false);
    const { tab } = await mountLocal();
    splitPane(tab);
    await flush();
    await fireEvent.click(screen.getAllByRole("button", { name: "Bölmeyi kapat" })[0]);
    await flush();
    expect(ask).toHaveBeenCalledOnce();
    expect(tab.panes).toHaveLength(2);

    ask.mockResolvedValue(true);
    await fireEvent.click(screen.getAllByRole("button", { name: "Bölmeyi kapat" })[0]);
    await flush();
    expect(tab.panes).toHaveLength(1);
  });
});

describe("TerminalPane — OSC 7 klasör bildirimi", () => {
  it("SSH kabuğunun bildirdiği klasör bölmeye yazılır (yüzde kodu çözülür)", async () => {
    const { tab, term } = await mountSsh(() => undefined);
    const pane = tab.panes[0];
    expect(term.osc(7, "file://web-01/home/root/Belgeler%20Yeni")).toBe(true);
    expect(pane.cwd).toBe("/home/root/Belgeler Yeni");
    // Kabuk kendi HOSTNAME'ini bildirir (bağlantı adresiyle eşleşmesi beklenemez): ana makine kısmı yok sayılır
    term.osc(7, "file://baska-makine/var/log");
    expect(pane.cwd).toBe("/var/log");
    term.osc(7, "file:///tmp");
    expect(pane.cwd).toBe("/tmp");
  });

  it("biçimi bozuk OSC 7 yok sayılır ama dizi tüketilir", async () => {
    const { tab, term } = await mountSsh(() => undefined);
    const pane = tab.panes[0];
    term.osc(7, "file://web-01/srv");
    for (const bad of ["", "/etc", "http://web-01/etc", "file://web-01", "file:/etc", "FILE://h/etc"]) {
      expect(term.osc(7, bad)).toBe(true);
      expect(pane.cwd).toBe("/srv");
    }
  });

  it("yerel sekmede OSC 7 yok sayılır (klasör izlenmez)", async () => {
    const { pane, term } = await mountLocal();
    expect(term.osc(7, "file://localhost/tmp")).toBe(true);
    expect(pane.cwd).toBeNull();
  });
});

describe("TerminalPane — odak koruması ve kaldırma temizliği", () => {
  it("bölme içi etkileşimli denetim odaktayken term.focus() odağı çalmaz", async () => {
    const { tab, term } = await mountLocal();
    setMultiExec(true);
    await flush();
    const box = screen.getByRole("checkbox", { name: "Çoklu" }) as HTMLInputElement;
    tab.focusedPane = "other";
    await flush();
    const before = term.focusCount;
    box.focus();
    await fireEvent.focusIn(box);
    await flush();
    expect(document.activeElement).toBe(box);
    expect(term.focusCount).toBe(before);
  });

  it("açık bir diyalog varken bölme odağı çalmaz", async () => {
    const { tab, pane, term } = await mountLocal();
    tab.focusedPane = "other";
    await flush();
    const dlg = document.body.appendChild(document.createElement("dialog"));
    dlg.setAttribute("open", "");
    const before = term.focusCount;
    tab.focusedPane = pane.id;
    await flush();
    expect(term.focusCount).toBe(before);
    dlg.remove();
  });

  it("başka sekme/bölme kapatılınca (focusSeq) etkin bölme odağı geri alır", async () => {
    const { term } = await mountLocal();
    const before = term.focusCount;
    app.focusSeq++;
    await flush();
    expect(term.focusCount).toBe(before + 1);
  });

  it("kaldırılırken pane.termId sıfırlanmış olsa bile açtığı terminali kapatır", async () => {
    const { ipc, pane, unmount } = await mountLocal();
    expect(pane.termId).toBe("t1");
    pane.termId = null;
    unmount();
    await flush();
    expect(ipc.argsOf("term_close")).toEqual([{ termId: "t1" }]);
  });
});
