import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, expectAccessibleNames, flush, mockApi } from "./test-utils";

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

import { app, type Pane, type Tab } from "../lib/app.svelte";
import TabBar from "./TabBar.svelte";

const pane = (o: Partial<Pane> = {}): Pane => ({
  id: `pane-${Math.random()}`,
  key: 0,
  termId: null,
  exited: false,
  exitCode: null,
  joined: false,
  cwd: null,
  logging: false,
  searchSeq: 0,
  ...o,
});

const tab = (o: Partial<Tab> & Pick<Tab, "id" | "kind" | "title">): Tab => ({
  shell: null,
  req: null,
  connId: null,
  connecting: false,
  panes: o.kind === "local" || o.kind === "ssh" ? [pane()] : [],
  layout: { cols: 1, rows: 1 },
  focusedPane: "",
  sidePanel: true,
  follow: true,
  offerSave: false,
  reconnect: null,
  ...o,
});

function setTabs(tabs: Tab[], activeId: string | null = tabs[0]?.id ?? null): void {
  app.tabs = tabs;
  app.order = tabs.map((t) => t.id);
  app.activeId = activeId;
}

let ipc: ReturnType<typeof mockApi>;
const scrollIntoView = vi.fn();

beforeEach(() => {
  localStorage.clear();
  // jsdom scrollIntoView uygulamıyor
  Element.prototype.scrollIntoView = scrollIntoView;
  scrollIntoView.mockClear();
  ipc = mockApi();
  Object.assign(app, { connections: {}, multiExec: false, sidebarOpen: true });
  setTabs([
    tab({ id: "t1", kind: "local", title: "bash" }),
    tab({ id: "t2", kind: "ssh", title: "web-1", connId: "c1" }),
    tab({ id: "t3", kind: "sftp", title: "SFTP: web-1", connId: "c1" }),
  ]);
  app.connections = { c1: { label: "web-1", profileId: "p1", status: "connected" } };
});

afterEach(() => clearMocks());

const tabGroup = (title: string) => screen.getByRole("group", { name: title });
const tabButton = (title: string) => within(tabGroup(title)).getByRole("button", { name: new RegExp(`^${title}`) });
const tabTitles = () => screen.getAllByRole("group").map((g) => g.getAttribute("aria-label"));

describe("TabBar — sekmeler", () => {
  it("sekmeleri app.order sırasıyla çizer; etkin sekme aria-current=page", () => {
    app.order = ["t3", "t1", "t2"];
    app.activeId = "t2";
    render(TabBar);
    expect(tabTitles()).toEqual(["SFTP: web-1", "bash", "web-1"]);
    expect(tabButton("web-1").getAttribute("aria-current")).toBe("page");
    expect(tabButton("bash").hasAttribute("aria-current")).toBe(false);
  });

  it("sekmeye tıklamak onu etkinleştirir ve görünür alana kaydırır", async () => {
    render(TabBar);
    scrollIntoView.mockClear();
    await fireEvent.click(tabButton("SFTP: web-1"));
    expect(app.activeId).toBe("t3");
    expect(tabButton("SFTP: web-1").getAttribute("aria-current")).toBe("page");
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.contexts[0]).toBe(tabGroup("SFTP: web-1"));
  });

  it("bağlantı durumu ekran okuyucu metniyle bildirilir", () => {
    app.tabs.push(
      tab({ id: "t4", kind: "ssh", title: "db", connecting: true }),
      tab({ id: "t5", kind: "ssh", title: "eski", connId: "gone" }),
      tab({ id: "t6", kind: "forwards", title: "Port yönlendirme" }),
      tab({ id: "t7", kind: "local", title: "zsh", panes: [pane({ exited: true })] }),
    );
    app.order.push("t4", "t5", "t6", "t7");
    render(TabBar);
    expect(tabButton("bash").textContent).toContain("(bağlı)");
    expect(tabButton("web-1").textContent).toContain("(bağlı)");
    expect(tabButton("db").textContent).toContain("(bağlanıyor)");
    expect(tabButton("eski").textContent).toContain("(kapalı)");
    expect(tabButton("zsh").textContent).toContain("(kapalı)");
    expect(tabButton("Port yönlendirme").textContent).not.toMatch(/\((bağlı|bağlanıyor|kapalı)\)/);
  });

  it("dikey fare tekerleği sekme şeridini yatay kaydırır; yatay kaydırmaya karışmaz", async () => {
    render(TabBar);
    const strip = tabGroup("bash").parentElement!;
    await fireEvent.wheel(strip, { deltaY: 40 });
    expect(strip.scrollLeft).toBe(40);
    await fireEvent.wheel(strip, { deltaY: 40, deltaX: 10 });
    expect(strip.scrollLeft).toBe(40);
  });

  it("durum değişince sekme metni güncellenir", async () => {
    render(TabBar);
    app.connections.c1.status = "closed";
    await tick();
    expect(tabButton("web-1").textContent).toContain("(kapalı)");
  });
});

describe("TabBar — kapatma", () => {
  it("kapat düğmesi sekmeyi kapatır; etkin sekme kapanınca sağdaki etkinleşir", async () => {
    render(TabBar);
    await fireEvent.click(screen.getByRole("button", { name: "Sekmeyi kapat: bash" }));
    expect(tabTitles()).toEqual(["web-1", "SFTP: web-1"]);
    expect(app.activeId).toBe("t2");
  });

  it("son sekme kapanınca soldaki etkinleşir; hepsi kapanınca etkin sekme kalmaz", async () => {
    app.activeId = "t3";
    render(TabBar);
    await fireEvent.click(screen.getByRole("button", { name: "Sekmeyi kapat: SFTP: web-1" }));
    expect(app.activeId).toBe("t2");
    await fireEvent.click(screen.getByRole("button", { name: "Sekmeyi kapat: web-1" }));
    await fireEvent.click(screen.getByRole("button", { name: "Sekmeyi kapat: bash" }));
    expect(screen.queryAllByRole("group")).toHaveLength(0);
    expect(app.activeId).toBeNull();
  });

  it("etkin olmayan sekmeyi kapatmak etkin sekmeyi değiştirmez; terminal odağı geri istenir", async () => {
    app.activeId = "t3";
    render(TabBar);
    const seq = app.focusSeq;
    await fireEvent.click(screen.getByRole("button", { name: "Sekmeyi kapat: bash" }));
    await flush();
    expect(app.activeId).toBe("t3");
    expect(app.focusSeq).toBe(seq + 1);
  });

  it("bağlantıyı kullanan son sekme kapanınca SSH bağlantısı kesilir", async () => {
    render(TabBar);
    await fireEvent.click(screen.getByRole("button", { name: "Sekmeyi kapat: web-1" }));
    await flush();
    expect(ipc.called("ssh_disconnect")).toBe(false); // SFTP sekmesi hâlâ kullanıyor
    await fireEvent.click(screen.getByRole("button", { name: "Sekmeyi kapat: SFTP: web-1" }));
    await flush();
    expect(ipc.argsOf("ssh_disconnect")).toEqual([{ connId: "c1" }]);
    expect(app.connections).toEqual({});
  });

  it("orta tık sekmeyi kapatır; diğer düğmeler kapatmaz", async () => {
    render(TabBar);
    await fireEvent(tabButton("web-1"), new MouseEvent("auxclick", { bubbles: true, button: 2 }));
    expect(tabTitles()).toHaveLength(3);
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 1 });
    tabButton("web-1").dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true); // otomatik kaydırma başlamasın
    await fireEvent(tabButton("web-1"), new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    expect(tabTitles()).toEqual(["bash", "SFTP: web-1"]);
  });
});

describe("TabBar — sürükleyerek sıralama", () => {
  it("bir sekmeyi diğerinin üzerine pointer ile sürüklemek sırayı değiştirir", async () => {
    render(TabBar);
    expect(tabGroup("bash").getAttribute("draggable")).toBeNull();
    await fireEvent.pointerDown(tabGroup("bash"), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    await fireEvent.pointerMove(tabGroup("SFTP: web-1"), { clientX: 200, clientY: 10, pointerId: 1, buttons: 1 });
    await fireEvent.pointerUp(tabGroup("SFTP: web-1"), { clientX: 200, clientY: 10, pointerId: 1 });
    expect(app.order).toEqual(["t2", "t3", "t1"]);
    expect(tabTitles()).toEqual(["web-1", "SFTP: web-1", "bash"]);
  });

  it("aynı yere bırakmak veya sürüklemesiz bırakma sırayı değiştirmez", async () => {
    render(TabBar);
    await fireEvent.pointerDown(tabGroup("web-1"), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    await fireEvent.pointerMove(tabGroup("web-1"), { clientX: 20, clientY: 10, pointerId: 1, buttons: 1 });
    await fireEvent.pointerUp(tabGroup("web-1"), { clientX: 20, clientY: 10, pointerId: 1 });
    await fireEvent.pointerUp(tabGroup("bash"), { clientX: 20, clientY: 10, pointerId: 1 });
    expect(app.order).toEqual(["t1", "t2", "t3"]);
  });

  it("pointercancel ile iptal edilen sürükleme sonraki bırakmayı etkilemez", async () => {
    render(TabBar);
    await fireEvent.pointerDown(tabGroup("bash"), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    await fireEvent.pointerMove(tabGroup("SFTP: web-1"), { clientX: 200, clientY: 10, pointerId: 1, buttons: 1 });
    await fireEvent.pointerCancel(window, { pointerId: 1 });
    await fireEvent.pointerUp(tabGroup("SFTP: web-1"), { clientX: 200, clientY: 10, pointerId: 1 });
    expect(app.order).toEqual(["t1", "t2", "t3"]);
  });

  it("sürükleme eşiğinin altındaki hareket sırayı değiştirmez", async () => {
    render(TabBar);
    await fireEvent.pointerDown(tabGroup("bash"), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    await fireEvent.pointerMove(tabGroup("SFTP: web-1"), { clientX: 12, clientY: 10, pointerId: 1, buttons: 1 });
    await fireEvent.pointerUp(tabGroup("SFTP: web-1"), { clientX: 12, clientY: 10, pointerId: 1 });
    expect(app.order).toEqual(["t1", "t2", "t3"]);
  });
});

describe("TabBar — araç düğmeleri", () => {
  it("kenar çubuğu düğmesi durumu aç/kapatır ve aria-pressed ile bildirir", async () => {
    render(TabBar);
    const btn = screen.getByRole("button", { name: "Kenar çubuğunu aç/kapat" });
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    await fireEvent.click(btn);
    expect(app.sidebarOpen).toBe(false);
    expect(btn.getAttribute("aria-pressed")).toBe("false");
  });

  it("+ düğmesi yeni yerel terminal sekmesi açar ve etkinleştirir", async () => {
    render(TabBar);
    await fireEvent.click(screen.getByRole("button", { name: "Yeni yerel terminal" }));
    expect(tabTitles()).toEqual(["bash", "web-1", "SFTP: web-1", "Yerel terminal"]);
    expect(tabButton("Yerel terminal").getAttribute("aria-current")).toBe("page");
  });

  it("Çoklu komut açılınca yalnızca etkin sekmenin bölmeleri katılır ve rozet görünür; tekrar tıklayınca kapanır", async () => {
    render(TabBar);
    const btn = screen.getByRole("button", { name: "Çoklu komut" });
    expect(btn.getAttribute("aria-pressed")).toBe("false");
    await fireEvent.click(btn);
    expect(app.multiExec).toBe(true);
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    // Etkin sekme t1 (bash) katılır; arka plandaki t2 (web-1) katılmaz
    expect(app.tabs[0].panes.every((p) => p.joined)).toBe(true);
    expect(app.tabs[1].panes.every((p) => !p.joined)).toBe(true);
    expect(tabGroup("bash").querySelector("[data-broadcast-badge]")).not.toBeNull();
    expect(tabGroup("web-1").querySelector("[data-broadcast-badge]")).toBeNull();
    await fireEvent.click(btn);
    expect(app.multiExec).toBe(false);
    expect(tabGroup("bash").querySelector("[data-broadcast-badge]")).toBeNull();
  });

  it("arka plan sekmesinde bell etkinliği nokta gösterir, etkinleşince gizlenir", async () => {
    app.tabs[1].bell = true;
    render(TabBar);
    expect(tabGroup("web-1").querySelector("[data-bell-dot]")).not.toBeNull();
    await fireEvent.click(tabButton("web-1"));
    await tick();
    expect(tabGroup("web-1").querySelector("[data-bell-dot]")).toBeNull();
  });

  it("boş alana çift tıklamak yeni yerel terminal açar", async () => {
    const { container } = render(TabBar);
    const spacer = container.querySelector("[data-tab-spacer]")!;
    await fireEvent.dblClick(spacer);
    expect(tabTitles()).toEqual(["bash", "web-1", "SFTP: web-1", "Yerel terminal"]);
  });

  it("Port yönlendirme düğmesi yönlendirme sekmesini açar; varsa ona geçer", async () => {
    render(TabBar);
    const btn = screen.getByRole("button", { name: "Port yönlendirme" });
    await fireEvent.click(btn);
    await fireEvent.click(tabButton("bash"));
    await fireEvent.click(btn);
    expect(tabTitles().filter((t) => t === "Port yönlendirme")).toHaveLength(1);
    expect(app.activeId).toBe(app.tabs.find((t) => t.kind === "forwards")?.id);
  });
});

describe("TabBar — sekme menüsü", () => {
  const labels = () => screen.queryAllByRole("menuitem").map((b) => b.textContent?.trim());

  it("sağ tık menüsü: kapatma öğeleri sıraya göre çıkar ve çalışır", async () => {
    render(TabBar);
    await fireEvent.contextMenu(tabButton("web-1"));
    expect(labels()).toEqual(["Kapat", "Diğer sekmeleri kapat", "Sağdaki sekmeleri kapat", "Tüm sekmeleri kapat", "Sekmeyi yeniden adlandır", "Çoğalt"]);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Sağdaki sekmeleri kapat" }));
    await tick();
    expect(tabTitles()).toEqual(["bash", "web-1"]);
    await fireEvent.contextMenu(tabButton("web-1"));
    expect(labels()).toEqual(["Kapat", "Diğer sekmeleri kapat", "Tüm sekmeleri kapat", "Sekmeyi yeniden adlandır", "Çoğalt"]);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Diğer sekmeleri kapat" }));
    await tick();
    expect(tabTitles()).toEqual(["web-1"]);
  });

  it("sekmeyi yeniden adlandırma ve tüm sekmeleri kapatma çalışır; bağlı SSH sekmesinde Yeniden bağlan çıkar", async () => {
    app.tabs[1].req = { host: "h", port: 22, username: "u" } as unknown as Tab["req"];
    render(TabBar);

    // Bağlı SSH sekmesinde de Yeniden bağlan görünür
    await fireEvent.contextMenu(tabButton("web-1"));
    expect(labels()).toContain("Yeniden bağlan");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Sekmeyi yeniden adlandır" }));
    await tick();
    const input = screen.getByRole("textbox", { name: "Sekmeyi yeniden adlandır" }) as HTMLInputElement;
    await fireEvent.input(input, { target: { value: "prod-api" } });
    await fireEvent.keyDown(input, { key: "Enter" });
    await tick();
    expect(tabTitles()).toContain("prod-api");

    await fireEvent.contextMenu(tabButton("prod-api"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Tüm sekmeleri kapat" }));
    await tick();
    expect(screen.queryAllByRole("group")).toHaveLength(0);
  });

  it("Shift+F10 menüyü açar; Esc kapatınca odak sekmeye döner", async () => {
    render(TabBar);
    const b = tabButton("bash");
    b.focus();
    await fireEvent.keyDown(b, { key: "F10", shiftKey: true });
    expect(screen.getByRole("menu")).toBeTruthy();
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(b);
  });

  it("yerel sekmeyi çoğaltır; kopuk SSH sekmesinde Yeniden bağlan çıkar", async () => {
    ipc = mockApi({ local_open: () => "x", ssh_connect: () => ({ status: "connected", connId: "c9" }) });
    app.tabs[1].req = { host: "h", port: 22, username: "u" } as unknown as Tab["req"];
    app.connections = {};
    render(TabBar);
    await fireEvent.contextMenu(tabButton("bash"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Çoğalt" }));
    await tick();
    expect(tabTitles()).toEqual(["bash", "web-1", "SFTP: web-1", "bash"]);
    await fireEvent.contextMenu(tabButton("web-1"));
    expect(labels()).toContain("Yeniden bağlan");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Yeniden bağlan" }));
    await flush();
    expect(ipc.called("ssh_connect")).toBe(true);
  });
});

describe("TabBar — taşma ve yeniden adlandırma isteği", () => {
  it("sekmeler sığmazsa Tüm sekmeler listesi çıkar; seçilen sekme etkinleşir", async () => {
    const observers: (() => void)[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          observers.push(cb);
        }
        observe() {}
        disconnect() {}
      },
    );
    try {
      render(TabBar);
      await flush();
      expect(screen.queryByRole("button", { name: "Tüm sekmeler" })).toBeNull();
      const strip = tabGroup("bash").parentElement!;
      Object.defineProperty(strip, "scrollWidth", { configurable: true, value: 900 });
      Object.defineProperty(strip, "clientWidth", { configurable: true, value: 300 });
      observers.forEach((cb) => cb());
      await flush();
      await fireEvent.click(screen.getByRole("button", { name: "Tüm sekmeler" }));
      const items = screen.getAllByRole("menuitem").map((m) => m.textContent?.trim());
      expect(items).toEqual(["bash ✓", "web-1", "SFTP: web-1"]);
      await fireEvent.click(screen.getByRole("menuitem", { name: "SFTP: web-1" }));
      expect(app.activeId).toBe("t3");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("app.renameId (komut paleti) sekmenin ad alanını açar", async () => {
    render(TabBar);
    app.renameId = "t2";
    await flush();
    const input = screen.getByRole("textbox", { name: "Sekmeyi yeniden adlandır" }) as HTMLInputElement;
    expect(input.value).toBe("web-1");
    expect(app.renameId).toBeNull();
  });
});

describe("TabBar — erişilebilirlik", () => {
  it("tüm denetimlerin erişilebilir adı var (sekmeli ve sekmesiz)", () => {
    const { container, unmount } = render(TabBar);
    expectAccessibleNames(container);
    unmount();
    setTabs([]);
    expectAccessibleNames(render(TabBar).container);
  });
});
