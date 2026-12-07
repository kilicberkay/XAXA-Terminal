import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, flush, mockApi } from "./components/test-utils";

// jsdom matchMedia sağlamıyor; settings.svelte modül yüklenirken çağırıyor
vi.hoisted(() => {
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
});

// Kısayolların çağırdığı eylemler izlenir; durum (app) gerçek kalır.
vi.mock("./lib/app.svelte", async (orig) => {
  const m = await orig<typeof import("./lib/app.svelte")>();
  return {
    ...m,
    initVault: vi.fn(async () => {}),
    loadShells: vi.fn(async () => {}),
    cycleTab: vi.fn(),
    openLocal: vi.fn(),
    closeTab: vi.fn(),
    closePane: vi.fn(),
    requestClosePane: vi.fn(async () => {}),
    splitPane: vi.fn(),
    focusAdjacentPane: vi.fn(),
    lockVault: vi.fn(),
  };
});

// Olay dinleyicilerinin kurulup kaldırıldığı izlenir.
const unlisten = vi.hoisted(() => ({ count: 0 }));
vi.mock("./lib/api", async (orig) => {
  const m = await orig<typeof import("./lib/api")>();
  const on = () => vi.fn(async () => () => void unlisten.count++);
  return { ...m, onTermExit: on(), onSshClosed: on(), onFtpClosed: on(), onVaultLocked: on() };
});

import * as apiMod from "./lib/api";
import * as appMod from "./lib/app.svelte";
import { app } from "./lib/app.svelte";
import { settings } from "./lib/settings.svelte";
import { toasts } from "./lib/toast.svelte";
import App from "./App.svelte";

const key = (init: KeyboardEventInit, target: EventTarget = window) => {
  const ev = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(ev);
  return ev;
};

let ipc: ReturnType<typeof mockApi>;

beforeEach(() => {
  vi.clearAllMocks();
  ipc = mockApi({ set_content_protection: () => null });
  app.vault = "unlocked";
  app.sidebarOpen = true;
  app.settingsOpen = false;
  app.tabs = [];
  app.order = [];
  app.activeId = null;
  app.profiles = [];
  app.snippets = [];
  settings.fontSize = 13;
  settings.autoLockMinutes = 15;
  settings.contentProtection = false;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  clearMocks();
});

describe("App", () => {
  it("açılışta kasa durumu ve kabuklar yüklenir, olay dinleyicileri kurulur ve kapanışta kaldırılır", async () => {
    const { unmount } = render(App);
    await flush();
    expect(appMod.initVault).toHaveBeenCalledOnce();
    expect(appMod.loadShells).toHaveBeenCalledOnce();
    expect(apiMod.onTermExit).toHaveBeenCalledWith(appMod.handleTermExit);
    expect(apiMod.onSshClosed).toHaveBeenCalledWith(appMod.handleSshClosed);
    expect(apiMod.onFtpClosed).toHaveBeenCalledWith(appMod.handleFtpClosed);
    expect(apiMod.onVaultLocked).toHaveBeenCalledWith(appMod.vaultLocked);
    unlisten.count = 0;
    unmount();
    expect(unlisten.count).toBe(4);
  });

  it("bileşen dinleyiciler kurulmadan kaldırılırsa geç çözülen dinleyiciler hemen temizlenir", async () => {
    let resolveTerm!: (fn: () => void) => void;
    const lateUnlisten = vi.fn();
    vi.mocked(apiMod.onTermExit).mockImplementationOnce(
      () => new Promise((r) => (resolveTerm = r)),
    );
    const { unmount } = render(App);
    unmount();
    resolveTerm(lateUnlisten);
    await flush();
    expect(lateUnlisten).toHaveBeenCalledOnce();
  });

  it("bir olay dinleyicisi başarısız olsa da diğerleri kurulup kapanışta temizlenir", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(apiMod.onSshClosed).mockRejectedValueOnce(new Error("dinlenemedi"));
    const { unmount } = render(App);
    await flush();
    unlisten.count = 0;
    unmount();
    expect(unlisten.count).toBe(3);
    errSpy.mockRestore();
  });

  it("uygulama kısayolları doğru eylemi çağırır ve olayı tüketir", async () => {
    render(App);
    await flush();
    expect(key({ key: "Tab", ctrlKey: true }).defaultPrevented).toBe(true);
    expect(appMod.cycleTab).toHaveBeenLastCalledWith(1);
    key({ key: "Tab", ctrlKey: true, shiftKey: true });
    expect(appMod.cycleTab).toHaveBeenLastCalledWith(-1);
    key({ key: "T", code: "KeyT", ctrlKey: true, shiftKey: true });
    expect(appMod.openLocal).toHaveBeenCalledWith(null);
    key({ key: "L", code: "KeyL", ctrlKey: true, shiftKey: true });
    expect(appMod.lockVault).toHaveBeenCalledOnce();
  });

  it("WebView sağ tık menüsü yalnızca metin alanlarında açılır", async () => {
    render(App);
    await flush();
    const menu = (el: Element) => {
      const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      el.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    const input = document.body.appendChild(document.createElement("input"));
    const term = document.body.appendChild(document.createElement("div"));
    term.className = "xterm";
    const termInput = term.appendChild(document.createElement("textarea"));
    expect(menu(document.body)).toBe(true);
    expect(menu(input)).toBe(false);
    expect(menu(termInput)).toBe(true);
    input.remove();
    term.remove();
  });

  it("modal açıkken uygulama kısayolları arkada çalışmaz; tarayıcı kısayolları yine engellenir, kilit çalışır", async () => {
    render(App);
    await flush();
    const dlg = document.createElement("dialog");
    dlg.setAttribute("open", "");
    document.body.append(dlg);
    try {
      expect(key({ key: "T", code: "KeyT", ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(false);
      key({ key: "Tab", ctrlKey: true });
      key({ key: ",", code: "Comma", ctrlKey: true });
      expect(appMod.openLocal).not.toHaveBeenCalled();
      expect(appMod.cycleTab).not.toHaveBeenCalled();
      expect(app.settingsOpen).toBe(false);
      expect(key({ key: "s", code: "KeyS", ctrlKey: true }).defaultPrevented).toBe(true);
      key({ key: "L", code: "KeyL", ctrlKey: true, shiftKey: true });
      expect(appMod.lockVault).toHaveBeenCalledOnce();
    } finally {
      dlg.remove();
    }
  });

  it("sekme yokken Ctrl+Shift+W / D bir şey yapmaz", async () => {
    render(App);
    await flush();
    key({ key: "W", code: "KeyW", ctrlKey: true, shiftKey: true });
    key({ key: "D", code: "KeyD", ctrlKey: true, shiftKey: true });
    expect(appMod.closeTab).not.toHaveBeenCalled();
    expect(appMod.splitPane).not.toHaveBeenCalled();
  });

  it("Ctrl+B terminal dışında kenar çubuğunu değiştirir; terminal içinde yalnızca Ctrl+Shift+B", async () => {
    render(App);
    await flush();
    key({ key: "b", code: "KeyB", ctrlKey: true });
    expect(app.sidebarOpen).toBe(false);

    const xterm = document.createElement("div");
    xterm.className = "xterm";
    const inner = document.createElement("textarea");
    xterm.append(inner);
    document.body.append(xterm);
    const plain = key({ key: "b", code: "KeyB", ctrlKey: true }, inner);
    expect(plain.defaultPrevented).toBe(false);
    expect(app.sidebarOpen).toBe(false);
    key({ key: "B", code: "KeyB", ctrlKey: true, shiftKey: true }, inner);
    expect(app.sidebarOpen).toBe(true);
    xterm.remove();
  });

  it("terminale ait kısayollar (Ctrl+C, Alt/Meta kombinasyonları) yakalanmaz", async () => {
    render(App);
    await flush();
    expect(key({ key: "c", code: "KeyC", ctrlKey: true }).defaultPrevented).toBe(false);
    expect(key({ key: "T", code: "KeyT", ctrlKey: true, shiftKey: true, altKey: true }).defaultPrevented).toBe(false);
    expect(key({ key: "Tab", ctrlKey: true, metaKey: true }).defaultPrevented).toBe(false);
    expect(appMod.openLocal).not.toHaveBeenCalled();
    expect(appMod.cycleTab).not.toHaveBeenCalled();
  });

  it("kilitliyken kısayollar çalışmaz, uygulama gizli ve etkisizdir, kilit ekranı görünür", async () => {
    app.vault = "locked";
    const { container } = render(App);
    await flush();
    expect(key({ key: "T", code: "KeyT", ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(false);
    expect(appMod.openLocal).not.toHaveBeenCalled();
    const shell = container.querySelector("div.h-screen") as HTMLElement;
    expect(shell.inert).toBe(true);
    expect(shell.classList.contains("invisible")).toBe(true);
    expect(document.querySelector("input[type=password]")).not.toBeNull();
  });

  it("boşta kalınca otomatik kilitlenir; etkinlik süreyi sıfırlar; 0 dakika kapalıdır", async () => {
    vi.useFakeTimers();
    settings.autoLockMinutes = 1;
    render(App);
    await vi.advanceTimersByTimeAsync(50_000);
    fireEvent.mouseDown(window);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(appMod.lockVault).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(appMod.lockVault).toHaveBeenCalled();

    vi.mocked(appMod.lockVault).mockClear();
    settings.autoLockMinutes = 0;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(appMod.lockVault).not.toHaveBeenCalled();
  });

  it("ekran görüntüsü koruması ayarı arka uca iletilir; açılamazsa hata bildirilir", async () => {
    settings.contentProtection = true;
    render(App);
    await flush();
    expect(ipc.argsOf("set_content_protection").at(-1)).toEqual({ enabled: true });

    clearMocks();
    mockApi({
      set_content_protection: () => {
        throw "desteklenmiyor";
      },
    });
    settings.contentProtection = false;
    await flush();
    expect(toasts.some((t) => t.message.includes("koruması"))).toBe(false);
    settings.contentProtection = true;
    await flush();
    expect(toasts.some((t) => t.kind === "error" && t.message.includes("desteklenmiyor"))).toBe(true);
  });

  it("terminal dışında Ctrl+S, Ctrl+P, Ctrl+R ve F5 tarayıcı kısayolları engellenir; terminal içinde engellenmez", async () => {
    render(App);
    await flush();
    expect(key({ key: "s", code: "KeyS", ctrlKey: true }).defaultPrevented).toBe(true);
    expect(key({ key: "s", code: "KeyS", metaKey: true }).defaultPrevented).toBe(true);
    expect(key({ key: "p", code: "KeyP", ctrlKey: true }).defaultPrevented).toBe(true);
    expect(key({ key: "r", code: "KeyR", ctrlKey: true }).defaultPrevented).toBe(true);
    expect(key({ key: "F5", code: "F5" }).defaultPrevented).toBe(true);

    const xterm = document.createElement("div");
    xterm.className = "xterm";
    const inner = document.createElement("textarea");
    xterm.append(inner);
    document.body.append(xterm);
    expect(key({ key: "s", code: "KeyS", ctrlKey: true }, inner).defaultPrevented).toBe(false);
    expect(key({ key: "r", code: "KeyR", ctrlKey: true }, inner).defaultPrevented).toBe(false);
    xterm.remove();
  });

  it("macOS Cmd desteği, Ctrl+, ayarlar, Ctrl+1..9 sekme geçişi ve yazı tipi boyutu kısayolları çalışır", async () => {
    app.tabs = [
      { id: "t1", kind: "local", title: "one", shell: null, req: null, connId: null, connecting: false, panes: [], layout: { cols: 1, rows: 1 }, focusedPane: "", sidePanel: true, follow: true, offerSave: false, reconnect: null },
      { id: "t2", kind: "local", title: "two", shell: null, req: null, connId: null, connecting: false, panes: [], layout: { cols: 1, rows: 1 }, focusedPane: "", sidePanel: true, follow: true, offerSave: false, reconnect: null },
    ];
    app.order = ["t1", "t2"];
    app.activeId = "t1";
    render(App);
    await flush();

    // macOS Cmd+Shift+T
    key({ key: "T", code: "KeyT", metaKey: true, shiftKey: true });
    expect(appMod.openLocal).toHaveBeenCalledWith(null);

    // Ctrl+, -> ayarlar
    key({ key: ",", code: "Comma", ctrlKey: true });
    expect(app.settingsOpen).toBe(true);

    // Ctrl+2 -> 2. sekme
    key({ key: "2", code: "Digit2", ctrlKey: true });
    expect(app.activeId).toBe("t2");
    key({ key: "9", code: "Digit9", ctrlKey: true });
    expect(app.activeId).toBe("t2");

    // Yazı tipi boyutu (+1, -1, sıfırla, 10..36 aralığı; Ctrl++ de büyütür)
    settings.fontSize = 35;
    key({ key: "=", code: "Equal", ctrlKey: true });
    expect(settings.fontSize).toBe(36);
    key({ key: "+", code: "Equal", ctrlKey: true, shiftKey: true });
    expect(settings.fontSize).toBe(36);
    key({ key: "-", code: "Minus", ctrlKey: true });
    expect(settings.fontSize).toBe(35);
    key({ key: "0", code: "Digit0", ctrlKey: true });
    expect(settings.fontSize).toBe(13);
  });

  it("Ctrl+Shift+W birden fazla bölme varsa önce odaklı bölmeyi kapatır; Ctrl+Alt+Ok bölmeler arası geçer", async () => {
    const p1 = { id: "p1", key: 0, termId: null, exited: false, exitCode: null, joined: true, cwd: null, logging: false, searchSeq: 0 };
    const p2 = { id: "p2", key: 0, termId: null, exited: false, exitCode: null, joined: true, cwd: null, logging: false, searchSeq: 0 };
    const tab = {
      id: "t1", kind: "sftp" as const, title: "one", shell: null, req: null, connId: null, connecting: false,
      panes: [p1, p2], layout: { cols: 2, rows: 1 }, focusedPane: "p2", sidePanel: true, follow: true, offerSave: false, reconnect: null,
    };
    app.tabs = [tab];
    app.order = ["t1"];
    app.activeId = "t1";
    render(App);
    await flush();

    key({ key: "ArrowRight", code: "ArrowRight", ctrlKey: true, altKey: true });
    expect(appMod.focusAdjacentPane).toHaveBeenLastCalledWith(app.tabs[0], 1, false);
    key({ key: "ArrowLeft", code: "ArrowLeft", ctrlKey: true, altKey: true });
    expect(appMod.focusAdjacentPane).toHaveBeenLastCalledWith(app.tabs[0], -1, false);
    key({ key: "ArrowUp", code: "ArrowUp", ctrlKey: true, altKey: true });
    expect(appMod.focusAdjacentPane).toHaveBeenLastCalledWith(app.tabs[0], -1, true);
    key({ key: "ArrowDown", code: "ArrowDown", ctrlKey: true, altKey: true });
    expect(appMod.focusAdjacentPane).toHaveBeenLastCalledWith(app.tabs[0], 1, true);

    const dialog = document.createElement("dialog");
    dialog.open = true;
    document.body.append(dialog);
    try {
      key({ key: "ArrowRight", code: "ArrowRight", ctrlKey: true, altKey: true });
      expect(appMod.focusAdjacentPane).toHaveBeenCalledTimes(4);
    } finally {
      dialog.remove();
    }

    // Onay (ayar açıksa) ve son bölmede sekmeyi kapatma requestClosePane'de
    key({ key: "W", code: "KeyW", ctrlKey: true, shiftKey: true });
    expect(appMod.requestClosePane).toHaveBeenCalledWith(app.tabs[0], "p2");
  });

  it("terminalde Ctrl+1..9 kabuğa kalır, Ctrl+Alt+1..9 sekme değiştirir; AltGr karakteri terminale gider", async () => {
    app.tabs = [
      { id: "t1", kind: "local", title: "one", shell: null, req: null, connId: null, connecting: false, panes: [], layout: { cols: 1, rows: 1 }, focusedPane: "", sidePanel: true, follow: true, offerSave: false, reconnect: null },
      { id: "t2", kind: "local", title: "two", shell: null, req: null, connId: null, connecting: false, panes: [], layout: { cols: 1, rows: 1 }, focusedPane: "", sidePanel: true, follow: true, offerSave: false, reconnect: null },
    ];
    app.order = ["t1", "t2"];
    app.activeId = "t1";
    render(App);
    await flush();
    const xterm = document.createElement("div");
    xterm.className = "xterm";
    const inner = document.createElement("textarea");
    xterm.append(inner);
    document.body.append(xterm);
    try {
      expect(key({ key: "2", code: "Digit2", ctrlKey: true }, inner).defaultPrevented).toBe(false);
      expect(app.activeId).toBe("t1");
      // Türkçe Q'da AltGr+7 = "{" (Ctrl+Alt olarak gelir)
      expect(key({ key: "{", code: "Digit7", ctrlKey: true, altKey: true }, inner).defaultPrevented).toBe(false);
      expect(key({ key: "2", code: "Digit2", ctrlKey: true, altKey: true }, inner).defaultPrevented).toBe(true);
      expect(app.activeId).toBe("t2");
    } finally {
      xterm.remove();
    }
  });

  it("özel kısayol varsayılanın yerine geçer; kısayol kaydedilirken uygulama kısayolu çalışmaz", async () => {
    settings.shortcuts = { newTab: "Ctrl+Shift+N" };
    try {
      render(App);
      await flush();
      key({ key: "T", code: "KeyT", ctrlKey: true, shiftKey: true });
      expect(appMod.openLocal).not.toHaveBeenCalled();
      key({ key: "N", code: "KeyN", ctrlKey: true, shiftKey: true });
      expect(appMod.openLocal).toHaveBeenCalledWith(null);

      const rec = document.createElement("button");
      rec.dataset.shortcutRecorder = "";
      document.body.append(rec);
      key({ key: "L", code: "KeyL", ctrlKey: true, shiftKey: true }, rec);
      expect(appMod.lockVault).not.toHaveBeenCalled();
      rec.remove();
    } finally {
      settings.shortcuts = {};
    }
  });

  it("Ctrl+K ve Ctrl+Shift+P komut paletini açıp kapatır; arama ve klavye ile komut çalıştırır", async () => {
    render(App);
    await flush();
    expect(document.querySelector('[role="combobox"]')).toBeNull();

    key({ key: "k", code: "KeyK", ctrlKey: true });
    await flush();
    const input = document.querySelector('[role="combobox"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(document.querySelector('[role="listbox"]')).not.toBeNull();

    await fireEvent.input(input, { target: { value: "Yeni yerel" } });
    await flush();
    await fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(appMod.openLocal).toHaveBeenCalledWith(null);
    expect(document.querySelector('[role="combobox"]')).toBeNull();

    // Terminal içinde Ctrl+Shift+P yine paleti açar
    const xterm = document.createElement("div");
    xterm.className = "xterm";
    const inner = document.createElement("textarea");
    xterm.append(inner);
    document.body.append(xterm);
    key({ key: "P", code: "KeyP", ctrlKey: true, shiftKey: true }, inner);
    await flush();
    expect(document.querySelector('[role="combobox"]')).not.toBeNull();
    await fireEvent.keyDown(document.querySelector('[role="combobox"]')!, { key: "Escape" });
    await flush();
    expect(document.querySelector('[role="combobox"]')).toBeNull();
    xterm.remove();
  });
});
