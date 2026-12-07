import { save } from "@tauri-apps/plugin-dialog";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answer, app, handleSshClosed, handleTermExit, openLocal, prompt, quickConnect, setMultiExec } from "../lib/app.svelte";
import { OSC7_HOOK } from "../lib/shell";
import { toasts } from "../lib/toast.svelte";
import TerminalTab from "./TerminalTab.svelte";
import { resetFakes, terms } from "./terminal-fakes";
import { clearMocks, expectAccessibleNames, flush, mockApi, type Handler } from "./test-utils";

// settings.svelte.ts yüklenirken matchMedia ister; jsdom'da yok. vi.hoisted içe aktarmalardan önce çalışır.
vi.hoisted(() => {
  window.matchMedia ??= (media: string) =>
    ({ matches: false, media, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
});

vi.mock("@xterm/xterm", () => import("./terminal-fakes"));
vi.mock("@xterm/addon-fit", () => import("./terminal-fakes"));
vi.mock("@xterm/addon-search", () => import("./terminal-fakes"));
vi.mock("@xterm/addon-webgl", () => import("./terminal-fakes"));
vi.mock("@xterm/addon-web-links", () => import("./terminal-fakes"));
vi.mock("@tauri-apps/plugin-dialog", async (orig) => ({
  ...(await orig<typeof import("@tauri-apps/plugin-dialog")>()),
  save: vi.fn(),
}));

const saveMock = vi.mocked(save);
const btn = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
/** Bölme kökü (başlığındaki "<başlık> #n" metninden) */
const paneRoot = (label: string) => screen.getByText(label).closest(".bg-term-bg") as HTMLElement;
const errors = () => toasts.filter((t) => t.kind === "error").map((t) => t.message);

async function mountLocal(extra: Record<string, Handler> = {}) {
  let n = 0;
  const ipc = mockApi({ local_open: () => `t${++n}`, ...extra });
  openLocal(null);
  const tab = app.tabs.at(-1)!;
  const r = render(TerminalTab, { tab });
  await flush();
  return { ipc, tab, ...r };
}

beforeEach(() => {
  resetFakes();
  saveMock.mockReset();
  app.tabs = [];
  app.order = [];
  app.activeId = null;
  app.connections = {};
  app.multiExec = false;
  toasts.length = 0;
});

afterEach(async () => {
  vi.useRealTimers();
  cleanup();
  await flush(); // kaldırma sırasındaki IPC çağrıları (unlisten, term_close) taklit kaldırılmadan bitsin
  vi.restoreAllMocks();
  clearMocks();
});

describe("TerminalTab — bölmeler", () => {
  it("tek bölmeyle açılır; kayıt düğmesi terminal açılana kadar devre dışı", async () => {
    mockApi({ local_open: () => "t1" });
    openLocal(null);
    render(TerminalTab, { tab: app.tabs[0] });
    expect(screen.getByText("varsayılan kabuk")).toBeTruthy();
    expect(btn("Oturumu kaydet…").disabled).toBe(true);
    await flush();
    expect(btn("Oturumu kaydet…").disabled).toBe(false);
    expect(terms).toHaveLength(1);
    // Tek bölmede bölme başlığı yok
    expect(screen.queryByRole("button", { name: "Bölmeyi kapat" })).toBeNull();
  });

  it("yan yana ve alt alta bölme yeni kabuk açar, ızgarayı büyütür ve yeni bölmeye odaklanır", async () => {
    const { ipc, tab, container } = await mountLocal();
    const grid = () => container.querySelector<HTMLElement>("[data-panes]")!.style;

    await fireEvent.click(btn("Yan yana böl"));
    await flush();
    expect(ipc.argsOf("local_open")).toHaveLength(2);
    expect(tab.panes.map((p) => p.termId)).toEqual(["t1", "t2"]);
    expect(tab.focusedPane).toBe(tab.panes[1].id);
    expect(grid().gridTemplateColumns).toBe("minmax(0px, 0.5fr) minmax(0px, 0.5fr)");
    expect(screen.getByText("Yerel terminal #1")).toBeTruthy();
    expect(screen.getByText("Yerel terminal #2")).toBeTruthy();

    await fireEvent.click(btn("Alt alta böl"));
    await flush();
    expect(tab.panes).toHaveLength(3);
    expect(tab.layout).toEqual({ cols: 2, rows: 2, main: true });
    expect(grid().gridTemplateRows).toBe("minmax(0px, 0.5fr) minmax(0px, 0.5fr)");
    expect(tab.focusedPane).toBe(tab.panes[2].id);
  });

  it("bölme çizgisi klavyeyle boyutlandırır; büyütme diğer bölmeyi gizler ve geri alınır", async () => {
    const { tab, container } = await mountLocal();
    await fireEvent.click(btn("Yan yana böl"));
    await flush();
    const sep = screen.getByRole("separator", { name: "Bölmeleri boyutlandır" });
    await fireEvent.keyDown(sep, { key: "ArrowRight" });
    expect(tab.sizes?.cols[0]).toBeCloseTo(0.55);
    expect(tab.sizes?.cols[1]).toBeCloseTo(0.45);
    await fireEvent.dblClick(sep);
    expect(tab.sizes).toBeNull();

    await fireEvent.click(screen.getAllByRole("button", { name: "Bölmeyi büyüt" })[0]);
    expect(tab.zoomed).toBe(tab.panes[0].id);
    const wrappers = container.querySelectorAll("[data-panes] > div:not([role=separator])");
    expect(container.querySelector<HTMLElement>("[data-panes]")!.style.gridTemplateColumns).toBe("minmax(0px, 1fr)");
    expect(wrappers[1].classList.contains("hidden")).toBe(true);
    expect(screen.queryByRole("separator", { name: "Bölmeleri boyutlandır" })).toBeNull();
    await fireEvent.click(screen.getAllByRole("button", { name: "Bölmeleri geri getir" })[0]);
    expect(tab.zoomed).toBeNull();
  });

  it("en fazla 9 bölme açılır", async () => {
    const { tab } = await mountLocal();
    for (let i = 0; i < 9; i++) await fireEvent.click(btn("Yan yana böl"));
    await flush();
    expect(tab.panes).toHaveLength(9);
    expect(tab.layout).toEqual({ cols: 3, rows: 3 });
    expect(terms).toHaveLength(9);
    expect(toasts.map((t) => t.message)).toContain("En fazla 9 bölme açılabilir");
  });

  it("düzen seçici: hücreye tıklamak düzeni kurar ve odaklı bölmeyi oraya taşır; küçük düzen gizler", async () => {
    const { tab } = await mountLocal();
    const first = tab.panes[0].id;
    await fireEvent.click(btn("Bölme düzeni"));
    const preset = btn("Büyük bölme + 2");
    expect(preset.getAttribute("aria-pressed")).toBe("false");
    await fireEvent.click(preset.querySelector('[data-cell="1"]')!);
    await flush();
    expect(tab.layout).toEqual({ cols: 2, rows: 2, main: true });
    expect(tab.panes.map((p) => p.id).indexOf(first)).toBe(1);
    expect(terms).toHaveLength(3);
    expect(screen.queryByRole("group", { name: "Bölme düzeni" })).toBeNull();

    await fireEvent.click(btn("Bölme düzeni"));
    expect(btn("Büyük bölme + 2").getAttribute("aria-pressed")).toBe("true");
    expect(btn("Tek bölme").title).toBe("Tek bölme · Gizlenecek terminal: 2");
    await fireEvent.keyDown(btn("2 sütun × 2 satır"), { key: "Escape" });
    expect(screen.queryByRole("group", { name: "Bölme düzeni" })).toBeNull();
  });

  it("düzen seçici: fareyle üstüne gelince açılır, ardından tıklamak kapatmaz; ayrılınca kapanır", async () => {
    await mountLocal();
    vi.useFakeTimers();
    const opener = btn("Bölme düzeni");
    const group = () => screen.queryByRole("group", { name: "Bölme düzeni" });
    await fireEvent.pointerEnter(opener.parentElement!, { pointerType: "mouse" });
    expect(group()).not.toBeNull();
    await fireEvent.click(opener);
    expect(group()).not.toBeNull();
    await fireEvent.click(opener); // ikinci tıklama kapatır
    expect(group()).toBeNull();
    await fireEvent.click(opener);
    expect(group()).not.toBeNull();
    await fireEvent.pointerLeave(opener.parentElement!, { pointerType: "mouse" });
    await vi.advanceTimersByTimeAsync(250);
    expect(group()).toBeNull();
    // Dokunmatikte üstüne gelme açmaz
    await fireEvent.pointerEnter(opener.parentElement!, { pointerType: "touch" });
    expect(group()).toBeNull();
  });

  it("tek bölmeye dönüş: diğerleri gizlenir, menüden geri getirilir veya onayla kapatılır", async () => {
    const { tab, container } = await mountLocal();
    await fireEvent.click(btn("Bölme düzeni"));
    await fireEvent.click(btn("2 sütun × 2 satır"));
    await flush();
    expect(terms).toHaveLength(4);
    await fireEvent.click(btn("Bölme düzeni"));
    await fireEvent.click(btn("Tek bölme"));
    await flush();
    expect(tab.panes).toHaveLength(4);
    const wrappers = [...container.querySelectorAll("[data-panes] > div:not([role=separator])")];
    expect(wrappers.filter((w) => !w.classList.contains("hidden"))).toHaveLength(1);
    expect(screen.queryByRole("separator", { name: "Bölmeleri boyutlandır" })).toBeNull();

    await fireEvent.click(btn("Gizli: 3"));
    // Yalnız menüyü açan düğme genişletilmiş görünür
    expect(btn("Gizli: 3").getAttribute("aria-expanded")).toBe("true");
    expect(btn("Oturumu kaydet…").getAttribute("aria-expanded")).toBe("false");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Yerel terminal #3" }));
    expect(tab.focusedPane).toBe(tab.panes[0].id);
    expect(screen.getByText("Yerel terminal #1")).toBeTruthy();

    await fireEvent.click(btn("Gizli: 3"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Gizlileri kapat" }));
    expect(prompt.current).toMatchObject({ type: "confirm", title: "Gizli terminaller kapatılsın mı?" });
    expect(tab.panes).toHaveLength(4); // onay bekleniyor
    answer(prompt.current!, true);
    await flush();
    expect(tab.panes).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /^Gizli:/ })).toBeNull();
  });

  it("ızgarada boş hücre yeni terminal açar", async () => {
    const { tab } = await mountLocal();
    await fireEvent.click(btn("Bölme düzeni"));
    await fireEvent.click(btn("2 sütun × 2 satır"));
    await flush();
    await fireEvent.click(within(paneRoot("Yerel terminal #4")).getByRole("button", { name: "Bölmeyi kapat" }));
    await flush();
    expect(tab.panes).toHaveLength(3);
    await fireEvent.click(btn("Yeni terminal"));
    await flush();
    expect(tab.panes).toHaveLength(4);
    expect(screen.queryByRole("button", { name: "Yeni terminal" })).toBeNull();
  });

  it("boş hücredeki başlatıcı başka kabuk ya da sunucu açar; dosya paneli odaktaki SSH bölmesini izler", async () => {
    app.shells = [{ id: "wsl:Debian", name: "Debian", path: "wsl.exe", args: [] }];
    app.profiles = [
      { id: "p1", name: "web", group: null, host: "h", port: 22, username: "u", auth: "password", keyPath: null, jumpProfileId: null, hasSecret: true },
    ];
    const { ipc, tab } = await mountLocal({
      ssh_connect: () => ({ status: "connected", connId: "c1" }),
      ssh_open_shell: () => "s1",
      ssh_stats: () => Promise.reject("desteklenmiyor"),
      sftp_list: () => [],
    });
    expect(screen.queryByRole("button", { name: "Dosya panelini aç/kapat" })).toBeNull();
    await fireEvent.click(btn("Bölme düzeni"));
    await fireEvent.click(btn("2 sütun × 2 satır"));
    await flush();
    await fireEvent.click(within(paneRoot("Yerel terminal #4")).getByRole("button", { name: "Bölmeyi kapat" }));
    await flush();
    await fireEvent.click(btn("Seç…"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Debian" }));
    await flush();
    expect(ipc.argsOf("local_open").at(-1)).toMatchObject({ shell: "wsl:Debian" });
    expect(screen.getByText("Debian #4")).toBeTruthy();

    // Bölmenin sağ tık menüsündeki "Bu bölmede aç…" ile aynı başlatıcı
    await fireEvent.contextMenu(paneRoot("Yerel terminal #3").querySelector("[dir=ltr]")!);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Bu bölmede aç…" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "web" }));
    await flush();
    expect(ipc.argsOf("ssh_open_shell")).toMatchObject([{ connId: "c1" }]);
    expect(tab.panes[2].source).toMatchObject({ kind: "ssh", connId: "c1" });
    expect(screen.getByText("web #3")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Dosya panelini aç/kapat" })).toBeTruthy();
    app.shells = [];
    app.profiles = [];
  });

  it("bölmeyi kapatmak yalnızca o terminali kapatır", async () => {
    const { ipc, tab } = await mountLocal();
    await fireEvent.click(btn("Yan yana böl"));
    await flush();

    await fireEvent.click(within(paneRoot("Yerel terminal #2")).getByRole("button", { name: "Bölmeyi kapat" }));
    await flush();
    expect(ipc.argsOf("term_close")).toEqual([{ termId: "t2" }]);
    expect(terms[1].disposed).toBe(true);
    expect(terms[0].disposed).toBe(false);
    expect(tab.panes.map((p) => p.termId)).toEqual(["t1"]);
    expect(tab.focusedPane).toBe(tab.panes[0].id);
    expect(screen.queryByRole("button", { name: "Bölmeyi kapat" })).toBeNull();
  });

  it("odak alan bölme odaklı olur; araç çubuğundaki arama o bölmede açılır", async () => {
    const { tab } = await mountLocal();
    await fireEvent.click(btn("Yan yana böl"));
    await flush();
    const focus = terms[0].focusCount;

    await fireEvent.focusIn(paneRoot("Yerel terminal #1"));
    await flush();
    expect(tab.focusedPane).toBe(tab.panes[0].id);
    expect(terms[0].focusCount).toBe(focus + 1);

    await fireEvent.click(btn("Terminalde ara"));
    await flush();
    expect(screen.getAllByRole("search")).toHaveLength(1);
    expect(within(paneRoot("Yerel terminal #1")).getByRole("search")).toBeTruthy();
  });

  it("çoklu komutta girdi katılan tüm bölmelere gider; katılmayan bölme yalnızca kendine yazar", async () => {
    const { ipc } = await mountLocal();
    await fireEvent.click(btn("Yan yana böl"));
    await flush();
    setMultiExec(true);
    await flush();

    terms[0].type("uptime\r");
    await flush();
    expect(ipc.argsOf("term_write")).toEqual([
      { termId: "t1", data: "uptime\r" },
      { termId: "t2", data: "uptime\r" },
    ]);

    await fireEvent.click(within(paneRoot("Yerel terminal #2")).getByRole("checkbox", { name: "Çoklu" }));
    ipc.calls.length = 0;
    terms[0].type("a");
    terms[1].type("b");
    await flush();
    expect(ipc.argsOf("term_write")).toEqual([
      { termId: "t1", data: "a" },
      { termId: "t2", data: "b" },
    ]);
  });
});

describe("TerminalTab — oturum kaydı", () => {
  const openMenu = async () => {
    await fireEvent.click(btn("Oturumu kaydet…"));
    expect(btn("Oturumu kaydet…").getAttribute("aria-expanded")).toBe("true");
    expect(screen.getAllByRole("menuitem").map((m) => m.textContent?.trim())).toEqual([
      "Düz metin (renk kodları olmadan)",
      "Ham (renk kodlarıyla)",
    ]);
  };

  it("ham kayıt: kaydetme diyaloğundan seçilen yola başlar, rozet görünür, durdurulabilir", async () => {
    saveMock.mockResolvedValue("/kayitlar/oturum.log");
    const { ipc } = await mountLocal();
    await openMenu();
    await fireEvent.click(screen.getByRole("menuitem", { name: "Ham (renk kodlarıyla)" }));
    await flush();

    expect(screen.queryByRole("menu")).toBeNull();
    expect(saveMock).toHaveBeenCalledWith({
      title: "Oturumu kaydet",
      defaultPath: expect.stringMatching(/^Yerel_terminal-\d{8}-\d{6}\.log$/),
      filters: [{ name: "Günlük dosyası", extensions: ["log", "txt"] }],
    });
    expect(ipc.argsOf("session_log_start")).toEqual([{ termId: "t1", path: "/kayitlar/oturum.log", plain: false }]);
    expect(screen.getByText("Kayıt")).toBeTruthy();
    // Araç çubuğu ve bölme başlığında durdurma düğmesi
    const stops = screen.getAllByRole("button", { name: "Oturum kaydını durdur" });
    expect(stops).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Oturumu kaydet…" })).toBeNull();

    await fireEvent.click(stops[0]);
    await flush();
    expect(ipc.argsOf("session_log_stop")).toEqual([{ termId: "t1" }]);
    expect(screen.queryByText("Kayıt")).toBeNull();
    expect(btn("Oturumu kaydet…")).toBeTruthy();
  });

  it("düz metin seçimi plain: true ile başlar", async () => {
    saveMock.mockResolvedValue("/tmp/a.txt");
    const { ipc } = await mountLocal();
    await openMenu();
    await fireEvent.click(screen.getByRole("menuitem", { name: "Düz metin (renk kodları olmadan)" }));
    await flush();
    expect(ipc.argsOf("session_log_start")).toEqual([{ termId: "t1", path: "/tmp/a.txt", plain: true }]);
  });

  it("diyalog iptal edilirse kayıt başlamaz", async () => {
    saveMock.mockResolvedValue(null);
    const { ipc } = await mountLocal();
    await openMenu();
    await fireEvent.click(screen.getByRole("menuitem", { name: "Ham (renk kodlarıyla)" }));
    await flush();
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(ipc.called("session_log_start")).toBe(false);
    expect(screen.queryByText("Kayıt")).toBeNull();
    expect(errors()).toEqual([]);
  });

  it("başlatma hatası bildirilir ve rozet görünmez", async () => {
    saveMock.mockResolvedValue("/salt-okunur/x.log");
    await mountLocal({ session_log_start: () => Promise.reject("izin reddedildi") });
    await openMenu();
    await fireEvent.click(screen.getByRole("menuitem", { name: "Ham (renk kodlarıyla)" }));
    await flush();
    expect(errors()).toEqual(["Kayıt başlatılamadı: izin reddedildi"]);
    expect(screen.queryByText("Kayıt")).toBeNull();
    expect(btn("Oturumu kaydet…")).toBeTruthy();
  });

  it("kayıt odaklı bölmede başlar", async () => {
    saveMock.mockResolvedValue("/tmp/b.log");
    const { ipc, tab } = await mountLocal();
    await fireEvent.click(btn("Yan yana böl"));
    await flush();
    expect(tab.focusedPane).toBe(tab.panes[1].id);
    await openMenu();
    await fireEvent.click(screen.getByRole("menuitem", { name: "Ham (renk kodlarıyla)" }));
    await flush();
    expect(ipc.argsOf("session_log_start")).toEqual([{ termId: "t2", path: "/tmp/b.log", plain: false }]);
    expect(within(paneRoot("Yerel terminal #2")).getByText("Kayıt")).toBeTruthy();
    expect(within(paneRoot("Yerel terminal #1")).queryByText("Kayıt")).toBeNull();
  });
});

describe("TerminalTab — oturum sonu ve yeniden bağlanma", () => {
  it("sonlanan bölme Yeniden başlat ile aynı terminalde (geçmiş korunarak) yeni kabukla açılır", async () => {
    const { ipc, tab } = await mountLocal();
    handleTermExit({ termId: "t1", code: 0 });
    await flush();
    expect(terms[0].text()).toContain("[oturum sonlandı: kod 0]");

    await fireEvent.click(btn("Yeniden başlat"));
    await flush();
    expect(ipc.argsOf("local_open")).toHaveLength(2);
    expect(terms).toHaveLength(1);
    expect(terms[0].disposed).toBe(false);
    expect(terms[0].text()).toContain("[oturum sonlandı: kod 0]");
    expect(terms[0].text()).toContain("── yeniden başlatıldı ──");
    // Yeni kabuk eski ekranın üstüne çizmesin: görünen ekran geçmişe kaydırılır, imleç başa alınır
    expect(terms[0].text()).toContain(`\x1b[J${"\n".repeat(terms[0].rows - 1)}\x1b[H`);
    expect(tab.panes[0].termId).toBe("t2");
    expect(screen.queryByRole("button", { name: "Yeniden başlat" })).toBeNull();

    // İkinci sonlanmada çıkış satırı yine yazılır; Enter yeniden başlatır
    handleTermExit({ termId: "t2", code: 1 });
    await flush();
    expect(terms[0].text()).toContain("[oturum sonlandı: kod 1]");
    expect(terms[0].key(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", cancelable: true }))).toBe(false);
    await flush();
    expect(ipc.argsOf("local_open")).toHaveLength(3);
    expect(tab.panes[0].termId).toBe("t3");
  });

  it("SSH: bağlanırken bekleme gösterilir; otomatik yeniden bağlanınca kabuk yeni bağlantıda açılır", async () => {
    let n = 0;
    let resolveFirst!: (v: unknown) => void;
    const ipc = mockApi({
      ssh_connect: () =>
        ++n === 1 ? new Promise((r) => (resolveFirst = r)) : { status: "connected", connId: "c2" },
      ssh_open_shell: (a) => `s-${a.connId}`,
      ssh_stats: () => Promise.reject("desteklenmiyor"),
    });
    quickConnect("root@sunucu");
    const tab = app.tabs[0];
    tab.sidePanel = false;
    render(TerminalTab, { tab });
    await flush();
    expect(screen.getByText("Bağlanıyor…")).toBeTruthy();
    expect(terms).toHaveLength(0);

    resolveFirst({ status: "connected", connId: "c1" });
    await flush();
    expect(screen.getByText("root@sunucu:22")).toBeTruthy();
    expect(ipc.argsOf("ssh_open_shell").map((a) => a.connId)).toEqual(["c1"]);
    expect(tab.panes[0].termId).toBe("s-c1");

    vi.useFakeTimers();
    handleSshClosed({ connId: "c1", reason: "eof" });
    await vi.advanceTimersByTimeAsync(2000);
    for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(0);
    expect(tab.connId).toBe("c2");
    expect(ipc.argsOf("ssh_open_shell").map((a) => a.connId)).toEqual(["c1", "c2"]);
    expect(tab.panes[0].termId).toBe("s-c2");
    expect(terms).toHaveLength(1);
    expect(terms[0].disposed).toBe(false);
    expect(terms[0].text()).toContain("── yeniden bağlandı ──");
    expect(ipc.argsOf("term_close")).toEqual([{ termId: "s-c1" }]);
  });
});

describe("TerminalTab — ilk bağlantı hatası", () => {
  it("bağlantı kurulamazsa sonsuz 'Bağlanıyor' yerine Yeniden bağlan gösterilir", async () => {
    let n = 0;
    const ipc = mockApi({
      ssh_connect: () => (++n === 1 ? Promise.reject("Bağlantı reddedildi") : new Promise(() => {})),
      ssh_stats: () => Promise.reject("desteklenmiyor"),
    });
    quickConnect("root@sunucu");
    const tab = app.tabs[0];
    tab.sidePanel = false;
    render(TerminalTab, { tab });
    await flush();
    expect(tab.connId).toBeFalsy();
    expect(screen.queryByText("Bağlanıyor…")).toBeNull();
    await fireEvent.click(btn("Yeniden bağlan"));
    await flush();
    expect(ipc.argsOf("ssh_connect")).toHaveLength(2);
    expect(screen.getByText("Bağlanıyor…")).toBeTruthy();
  });
});

describe("TerminalTab — klasör takibi (OSC 7)", () => {
  async function mountSshTab() {
    const ipc = mockApi({
      ssh_connect: () => ({ status: "connected", connId: "c1" }),
      ssh_open_shell: () => "s1",
      ssh_stats: () => Promise.reject("desteklenmiyor"),
    });
    quickConnect("root@sunucu");
    const tab = app.tabs[0];
    tab.sidePanel = false;
    tab.follow = true;
    render(TerminalTab, { tab });
    await flush();
    return { ipc, tab };
  }

  it("klasör bildirilmeden 'Takibi etkinleştir' OSC 7 kancasını terminale yazar; bildirim gelince düğme kalkar", async () => {
    const { ipc, tab } = await mountSshTab();
    await fireEvent.click(btn("Takibi etkinleştir"));
    await flush();
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "s1", data: OSC7_HOOK }]);

    terms[0].osc(7, "file://web-01/home/root");
    await flush();
    expect(tab.panes[0].cwd).toBe("/home/root");
    expect(screen.queryByRole("button", { name: "Takibi etkinleştir" })).toBeNull();
  });

  it("takip kapatılınca düğme gizlenir", async () => {
    const { tab } = await mountSshTab();
    expect(btn("Klasörü takip et").getAttribute("aria-pressed")).toBe("true");
    await fireEvent.click(btn("Klasörü takip et"));
    expect(tab.follow).toBe(false);
    expect(btn("Klasörü takip et").getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByRole("button", { name: "Takibi etkinleştir" })).toBeNull();
  });
});

describe("TerminalTab — erişilebilirlik", () => {
  it("yerel sekme: bölmeler, çoklu komut ve kayıt menüsü açıkken denetimler adlandırılmış", async () => {
    const { container } = await mountLocal();
    await fireEvent.click(btn("Yan yana böl"));
    setMultiExec(true);
    await flush();
    await fireEvent.click(btn("Oturumu kaydet…"));
    expect(screen.getByRole("menu")).toBeTruthy();
    expectAccessibleNames(container);
  });

  it("SSH sekmesi araç çubuğu denetimleri adlandırılmış", async () => {
    mockApi({
      ssh_connect: () => ({ status: "connected", connId: "c1" }),
      ssh_open_shell: () => "s1",
      ssh_stats: () => Promise.reject("desteklenmiyor"),
    });
    quickConnect("root@sunucu");
    const tab = app.tabs[0];
    tab.sidePanel = false;
    const { container } = render(TerminalTab, { tab });
    await flush();
    expect(btn("Dosya panelini aç/kapat").getAttribute("aria-pressed")).toBe("false");
    expect(btn("Bu oturumu kaydet")).toBeTruthy();
    expectAccessibleNames(container);
  });

  it("Yerel paneli göster: yan paneli açar, çift görünüme geçer, tercih kalıcı", async () => {
    localStorage.clear();
    mockApi({
      ssh_connect: () => ({ status: "connected", connId: "c1" }),
      ssh_open_shell: () => "s1",
      ssh_stats: () => Promise.reject("desteklenmiyor"),
      sftp_home: () => "/root",
      sftp_list: () => [],
      fs_home: () => "/home/me",
      fs_list: () => [],
    });
    quickConnect("root@sunucu");
    const tab = app.tabs[0];
    tab.sidePanel = false;
    render(TerminalTab, { tab });
    await flush();
    const b = btn("Yerel paneli göster");
    expect(b.getAttribute("aria-pressed")).toBe("false");
    await fireEvent.click(b);
    await flush();
    expect(b.getAttribute("aria-pressed")).toBe("true");
    expect(tab.sidePanel).toBe(true);
    expect(localStorage.getItem("xaxa.sideDual")).toBe("1");
    expect(screen.getByRole("region", { name: "Yerel dosyalar" })).toBeTruthy();
  });

  it("kayıt menüsü Esc ile kapanınca odak açan düğmeye döner", async () => {
    await mountLocal();
    const opener = btn("Oturumu kaydet…");
    await fireEvent.click(opener);
    const menu = screen.getByRole("menu");
    await fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("yan panel boyutlandırması pointercancel ile dinleyicileri temizler", async () => {
    localStorage.clear();
    mockApi({
      ssh_connect: () => ({ status: "connected", connId: "c1" }),
      ssh_open_shell: () => "s1",
      ssh_stats: () => Promise.reject("desteklenmiyor"),
      sftp_home: () => "/root",
      sftp_list: () => [],
    });
    quickConnect("root@sunucu");
    const tab = app.tabs[0];
    tab.sidePanel = true;
    render(TerminalTab, { tab });
    await flush();
    const sep = screen.getByRole("separator", { name: "Dosya paneli genişliği" });
    Object.defineProperty(sep.parentElement!, "clientWidth", { value: 1200, configurable: true });
    await fireEvent.pointerDown(sep, { clientX: 300, pointerId: 1 });
    await fireEvent.pointerCancel(sep, { pointerId: 1 });
    const afterCancel = Number(sep.getAttribute("aria-valuenow"));
    await fireEvent.pointerMove(sep, { clientX: 450, pointerId: 1 });
    expect(Number(sep.getAttribute("aria-valuenow"))).toBe(afterCancel);
  });
});
