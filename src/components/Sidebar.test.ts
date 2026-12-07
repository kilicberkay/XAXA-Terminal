import { fireEvent, render, screen, within } from "@testing-library/svelte";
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

import type { Profile } from "../lib/api";
import { app } from "../lib/app.svelte";
import { toasts } from "../lib/toast.svelte";
import Sidebar from "./Sidebar.svelte";

const prof = (o: Partial<Profile> & Pick<Profile, "id" | "name">): Profile => ({
  group: null,
  host: `${o.id}.example.com`,
  port: 22,
  username: "root",
  auth: "password",
  keyPath: null,
  jumpProfileId: null,
  hasSecret: false,
  ...o,
});

const PROFILES = [
  prof({ id: "p1", name: "web-1", group: "Üretim", host: "192.0.2.1" }),
  prof({ id: "p2", name: "db-1", group: "Üretim", host: "192.0.2.2", port: 2222, hasSecret: true }),
  prof({ id: "p3", name: "test-box", group: "Dev", username: "deploy", host: "İSTANBUL.local" }),
  prof({ id: "p4", name: "nas", host: "198.51.100.15" }),
];

let ipc: ReturnType<typeof mockApi>;
let saved: Profile[];

beforeEach(() => {
  localStorage.clear();
  saved = structuredClone(PROFILES);
  ipc = mockApi({
    profiles_list: () => saved,
    // Bağlantı denemesi bekler: sekme "bağlanıyor" durumunda kalır
    ssh_connect: () => new Promise(() => {}),
    profile_save: (a) => ({ ...(a.profile as Profile), id: "new", hasSecret: false }),
    ssh_config_hosts: () => [],
  });
  Object.assign(app, {
    profiles: structuredClone(PROFILES),
    shells: [
      { id: "/bin/bash", name: "bash", path: "/bin/bash", args: [] },
      { id: "/usr/bin/zsh", name: "zsh", path: "/usr/bin/zsh", args: [] },
    ],
    snippets: [],
    tabs: [],
    order: [],
    activeId: null,
    connections: {},
    recent: [],
    editor: null,
  });
  toasts.length = 0;
});

afterEach(() => clearMocks());

const nav = () => screen.getByRole("navigation", { name: "Oturum listesi" });
const profileButton = (name: string) => within(nav()).getByRole("button", { name: new RegExp(`^${name}`) });
const visibleNames = () => [...nav().querySelectorAll("li span.block.truncate.leading-5")].map((e) => e.textContent);

describe("Sidebar — profil listesi", () => {
  it("özel portlu IPv6 adresini köşeli parantezle ayırır", () => {
    app.profiles[0].host = "2001:db8::1";
    app.profiles[0].port = 2222;
    render(Sidebar);
    expect(screen.getByText("root@[2001:db8::1]:2222")).toBeTruthy();
  });

  it("profilleri gruplar: gruplar alfabetik, grupsuzlar en sonda, grup içinde ada göre sıralı ve sayılı", () => {
    render(Sidebar);
    const headers = within(nav())
      .getAllByRole("button", { expanded: true })
      .map((b) => b.textContent?.replace(/\s+/g, " ").trim());
    expect(headers).toEqual(["Dev 1", "Üretim 2", "Grupsuz 1"]);
    expect(visibleNames()).toEqual(["test-box", "db-1", "web-1", "nas"]);
    // Varsayılan olmayan port gösterilir, 22 gösterilmez
    expect(screen.getByText("root@192.0.2.2:2222")).toBeTruthy();
    expect(screen.getByText("root@192.0.2.1")).toBeTruthy();
  });

  it("grup başlığı tıklanınca daralır ve yeniden açılır", async () => {
    render(Sidebar);
    const header = within(nav()).getByRole("button", { name: /Üretim/ });
    await fireEvent.click(header);
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(within(nav()).queryByRole("button", { name: /^web-1/ })).toBeNull();
    expect(visibleNames()).toEqual(["test-box", "nas"]);
    await fireEvent.click(header);
    expect(header.getAttribute("aria-expanded")).toBe("true");
    expect(profileButton("web-1")).toBeTruthy();
  });

  it("tek ve grupsuz liste başlıksız çizilir", () => {
    app.profiles = [prof({ id: "a", name: "tek" })];
    render(Sidebar);
    expect(within(nav()).queryByRole("button", { expanded: true })).toBeNull();
    expect(within(nav()).queryByText("Grupsuz")).toBeNull();
    expect(profileButton("tek")).toBeTruthy();
  });

  it("profil yoksa boş durum mesajı gösterir", () => {
    app.profiles = [];
    render(Sidebar);
    expect(screen.getByText(/Henüz kayıtlı oturum yok/)).toBeTruthy();
  });
});

describe("Sidebar — arama", () => {
  it("ada, kullanici@sunucu'ya ve gruba göre süzer; Türkçe büyük/küçük harf duyarsız", async () => {
    render(Sidebar);
    const search = screen.getByRole("searchbox", { name: "Oturumlarda ara" });

    await fireEvent.input(search, { target: { value: "WEB" } });
    expect(visibleNames()).toEqual(["web-1"]);

    await fireEvent.input(search, { target: { value: "deploy@" } });
    expect(visibleNames()).toEqual(["test-box"]);

    await fireEvent.input(search, { target: { value: "üretim" } });
    expect(visibleNames()).toEqual(["db-1", "web-1"]);

    await fireEvent.input(search, { target: { value: "istanbul" } });
    expect(visibleNames()).toEqual(["test-box"]);

    // Türkçe arayüzde ASCII "I" "ı"ya dönüşmez; aksansız yazım da eşleşir
    await fireEvent.input(search, { target: { value: "ISTANBUL" } });
    expect(visibleNames()).toEqual(["test-box"]);
    await fireEvent.input(search, { target: { value: "uretim" } });
    expect(visibleNames()).toEqual(["db-1", "web-1"]);

    await fireEvent.input(search, { target: { value: "yok-böyle" } });
    expect(visibleNames()).toEqual([]);
    expect(screen.getByText("Eşleşen oturum yok.")).toBeTruthy();

    await fireEvent.input(search, { target: { value: "" } });
    expect(visibleNames()).toHaveLength(4);
  });
});

describe("Sidebar — oturum açma", () => {
  it("çift tıklama SSH sekmesi açar, bağlanmayı başlatır ve son kullanılanlara ekler", async () => {
    render(Sidebar);
    await fireEvent.dblClick(profileButton("db-1"));
    await flush();
    expect(app.tabs).toHaveLength(1);
    expect(app.tabs[0]).toMatchObject({ kind: "ssh", title: "db-1", connecting: true });
    expect(app.activeId).toBe(app.tabs[0].id);
    expect(ipc.argsOf("ssh_connect")[0].req).toMatchObject({
      host: "192.0.2.2",
      port: 2222,
      username: "root",
      profileId: "p2",
    });
    expect(app.recent).toEqual(["p2"]);
  });

  it("tek tıklama bağlantı açmaz", async () => {
    render(Sidebar);
    await fireEvent.click(profileButton("db-1"));
    expect(app.tabs).toHaveLength(0);
  });

  it("Enter tuşu SSH sekmesi açar", async () => {
    render(Sidebar);
    await fireEvent.keyDown(profileButton("nas"), { key: "Enter" });
    expect(app.tabs.map((t) => [t.kind, t.title])).toEqual([["ssh", "nas"]]);
  });

  it("ok tuşları görünür satırlar arasında odağı taşır", async () => {
    render(Sidebar);
    const rows = [...nav().querySelectorAll<HTMLButtonElement>("[data-row]")];
    rows[0].focus();
    await fireEvent.keyDown(rows[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(rows[1]);
    await fireEvent.keyDown(rows[1], { key: "ArrowUp" });
    expect(document.activeElement).toBe(rows[0]);
    await fireEvent.keyDown(rows[0], { key: "ArrowUp" });
    expect(document.activeElement).toBe(rows[0]);
  });

  it("satır düğmeleri SSH ve SFTP sekmesi açar", async () => {
    render(Sidebar);
    await fireEvent.click(screen.getByRole("button", { name: "SSH terminali: web-1" }));
    await fireEvent.click(screen.getByRole("button", { name: "SFTP: web-1" }));
    expect(app.tabs.map((t) => [t.kind, t.title])).toEqual([
      ["ssh", "web-1"],
      ["sftp", "SFTP: web-1"],
    ]);
  });
});

describe("Sidebar — bağlam menüsü", () => {
  it("sağ tık menüyü açar; ilk öğe odaklanır; Esc kapatır", async () => {
    render(Sidebar);
    await fireEvent.contextMenu(screen.getByText("web-1"));
    const menu = screen.getByRole("menu");
    const items = within(menu).getAllByRole("menuitem").map((b) => b.textContent?.trim());
    expect(items).toEqual([
      "SSH terminali",
      "SFTP",
      "Düzenle",
      "Kopyala",
      "Favorilere ekle",
      "Gruba taşı…",
      "Gruptan çıkar",
      "Sil",
    ]);
    expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "SSH terminali" }));
    await fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("Diğer işlemler düğmesi menüyü açar; kapanınca odak düğmeye döner", async () => {
    render(Sidebar);
    const more = screen.getByRole("button", { name: "Diğer işlemler: nas" });
    expect(more.getAttribute("aria-haspopup")).toBe("menu");
    await fireEvent.click(more);
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(more);
  });

  it("Shift+F10 ve ContextMenu tuşu klavyeden menüyü açar", async () => {
    render(Sidebar);
    const btn = profileButton("nas");
    await fireEvent.keyDown(btn, { key: "F10", shiftKey: true });
    expect(screen.getByRole("menu")).toBeTruthy();
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(document.activeElement).toBe(btn);
    await fireEvent.keyDown(btn, { key: "ContextMenu" });
    expect(screen.getByRole("menu")).toBeTruthy();
    // Shift'siz F10 menü açmaz
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await fireEvent.keyDown(btn, { key: "F10" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("SSH terminali ve SFTP öğeleri ilgili sekmeyi açar ve menüyü kapatır", async () => {
    render(Sidebar);
    await fireEvent.contextMenu(screen.getByText("web-1"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "SFTP" }));
    expect(screen.queryByRole("menu")).toBeNull();
    await fireEvent.contextMenu(screen.getByText("web-1"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "SSH terminali" }));
    expect(app.tabs.map((t) => [t.kind, t.title])).toEqual([
      ["sftp", "SFTP: web-1"],
      ["ssh", "web-1"],
    ]);
  });

  it("Düzenle profil düzenleyicisini o profille açar", async () => {
    render(Sidebar);
    await fireEvent.contextMenu(screen.getByText("db-1"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Düzenle" }));
    expect(app.editor?.profile?.id).toBe("p2");
  });

  it("Kopyala '(kopya)' adlı kaydedilmemiş taslağı düzenleyicide açar; parolanın kopyalanmadığını bildirir", async () => {
    render(Sidebar);
    await fireEvent.contextMenu(screen.getByText("db-1"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Kopyala" }));
    await flush();
    expect(ipc.called("profile_save")).toBe(false);
    const { id: _, hasSecret: __, ...rest } = PROFILES[1];
    expect(app.editor).toEqual({ profile: null, draft: { ...rest, name: "db-1 (kopya)" } });
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([
      ["info", "Kayıtlı parola ve TOTP kopyalanmaz; gerekirse kopyaya girin."],
    ]);
  });

  it("parolasız profil kopyalanırken not gösterilmez", async () => {
    render(Sidebar);
    await fireEvent.contextMenu(screen.getByText("nas"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Kopyala" }));
    expect(app.editor?.draft?.name).toBe("nas (kopya)");
    expect(toasts).toEqual([]);
  });
});

describe("Sidebar — silme", () => {
  async function askDelete(name: string) {
    await fireEvent.contextMenu(screen.getByText(name));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Sil" }));
    return screen.getByRole("dialog", { name: "Oturumu sil" });
  }

  it("onay penceresi profil adını gösterir; Vazgeç silmeden kapatır", async () => {
    render(Sidebar);
    const dlg = await askDelete("web-1");
    expect(within(dlg).getByText("web-1")).toBeTruthy();
    await fireEvent.click(within(dlg).getByRole("button", { name: "Vazgeç" }));
    expect((dlg as HTMLDialogElement).open).toBe(false);
    expect(ipc.called("profile_delete")).toBe(false);
  });

  it("onaylanınca profili siler (parolayı backend siler), son kullanılanlardan çıkarır, listeyi yeniler", async () => {
    app.recent = ["p2", "p1"];
    render(Sidebar);
    const dlg = await askDelete("db-1");
    saved = saved.filter((p) => p.id !== "p2");
    await fireEvent.click(within(dlg).getByRole("button", { name: "Sil" }));
    await flush();
    expect(ipc.called("secret_clear")).toBe(false);
    expect(ipc.argsOf("profile_delete")).toEqual([{ id: "p2" }]);
    expect(app.recent).toEqual(["p1"]);
    expect(JSON.parse(localStorage.getItem("xaxa.recent")!)).toEqual(["p1"]);
    expect((dlg as HTMLDialogElement).open).toBe(false);
    expect(within(nav()).queryByRole("button", { name: /^db-1/ })).toBeNull();
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["success", '"db-1" silindi']]);
  });

  it("parolası olmayan profilde kasaya dokunmaz", async () => {
    render(Sidebar);
    const dlg = await askDelete("nas");
    await fireEvent.click(within(dlg).getByRole("button", { name: "Sil" }));
    await flush();
    expect(ipc.called("secret_clear")).toBe(false);
    expect(ipc.argsOf("profile_delete")).toEqual([{ id: "p4" }]);
  });

  it("silme hata verirse hata bildirir ve son kullanılanları korur", async () => {
    mockApi({ profile_delete: () => Promise.reject("silinemedi") });
    app.recent = ["p4"];
    render(Sidebar);
    const dlg = await askDelete("nas");
    await fireEvent.click(within(dlg).getByRole("button", { name: "Sil" }));
    await flush();
    expect(app.recent).toEqual(["p4"]);
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["error", "silinemedi"]]);
  });

  it("atlama sunucusu olduğu için reddedilen silme parolayı silmez", async () => {
    ipc = mockApi({ profile_delete: () => Promise.reject("err.profile.jumpInUse") });
    render(Sidebar);
    const dlg = await askDelete("db-1");
    await fireEvent.click(within(dlg).getByRole("button", { name: "Sil" }));
    await flush();
    expect(ipc.called("secret_clear")).toBe(false);
    expect(toasts.map((t) => t.kind)).toEqual(["error"]);
  });
});

describe("Sidebar — hızlı bağlan", () => {
  const quick = () => screen.getByRole("textbox", { name: /Hızlı bağlan/ }) as HTMLInputElement;
  const submit = async (v: string) => {
    await fireEvent.input(quick(), { target: { value: v } });
    await fireEvent.submit(quick().form!);
  };

  it("geçerli girdi agent ile SSH sekmesi açar ve alanı temizler", async () => {
    render(Sidebar);
    await submit("deploy@example.com:2222");
    expect(app.tabs.map((t) => [t.kind, t.title])).toEqual([["ssh", "deploy@example.com"]]);
    expect(app.tabs[0].offerSave).toBe(true);
    await flush();
    expect(ipc.argsOf("ssh_connect")[0].req).toMatchObject({
      host: "example.com",
      port: 2222,
      username: "deploy",
      auth: "agent",
      profileId: null,
    });
    expect(quick().value).toBe("");
    expect(quick().getAttribute("aria-invalid")).toBe("false");
  });

  it("IPv6 köşeli parantezli adresi kabul eder", async () => {
    render(Sidebar);
    await submit("u@[::1]");
    expect(app.tabs[0].title).toBe("u@::1");
  });

  it("hatalı biçimde hata gösterir, alanı korur; yazmaya başlayınca hata kalkar", async () => {
    render(Sidebar);
    for (const bad of ["ssh -x sunucu", "u@h:70000", "u@h:0"]) {
      await submit(bad);
      expect(quick().getAttribute("aria-invalid")).toBe("true");
      expect(quick().getAttribute("aria-describedby")).toBe("quick-error");
      expect(screen.getByText("Biçim: [kullanici@]sunucu[:port] veya ssh [-p port] [-i anahtar] [-l kullanici] sunucu")).toBeTruthy();
      expect(quick().value).toBe(bad);
    }
    expect(app.tabs).toHaveLength(0);
    await fireEvent.input(quick(), { target: { value: "u@h" } });
    expect(quick().getAttribute("aria-invalid")).toBe("false");
    expect(screen.queryByText("Biçim: [kullanici@]sunucu[:port] veya ssh [-p port] [-i anahtar] [-l kullanici] sunucu")).toBeNull();
  });

  it("boş girdi hiçbir şey yapmaz", async () => {
    render(Sidebar);
    await submit("   ");
    expect(app.tabs).toHaveLength(0);
    expect(quick().getAttribute("aria-invalid")).toBe("false");
  });
});

describe("Sidebar — üst düğmeler ve yerel kabuklar", () => {
  it("Yeni oturum boş profil düzenleyicisini açar", async () => {
    render(Sidebar);
    await fireEvent.click(screen.getByRole("button", { name: "Yeni oturum" }));
    expect(app.editor).toEqual({ profile: null });
  });

  it("içe aktar düğmesi ssh config içe aktarma penceresini açar", async () => {
    render(Sidebar);
    await fireEvent.click(screen.getByRole("button", { name: "~/.ssh/config'den içe aktar" }));
    await flush();
    expect(screen.getByRole("dialog", { name: "~/.ssh/config içe aktar" })).toBeTruthy();
    expect(ipc.called("ssh_config_hosts")).toBe(true);
  });

  it("kabuk listesi: tıklanan kabukla yerel terminal açar; + varsayılan kabukla açar", async () => {
    render(Sidebar);
    await fireEvent.click(screen.getByRole("button", { name: "zsh" }));
    await fireEvent.click(screen.getByRole("button", { name: "Varsayılan kabukla yerel terminal aç" }));
    expect(app.tabs.map((t) => [t.kind, t.title, t.shell])).toEqual([
      ["local", "zsh", "/usr/bin/zsh"],
      ["local", "Yerel terminal", null],
    ]);
  });

  it("Yerel terminal bölümü daraltılabilir; kabuk yoksa bilgi gösterir", async () => {
    app.shells = [];
    render(Sidebar);
    expect(screen.getByText("Kabuk bulunamadı")).toBeTruthy();
    const toggle = screen.getByRole("button", { name: "Yerel terminal" });
    await fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Kabuk bulunamadı")).toBeNull();
  });

  it("Komutlar bölümü daraltılır ve tercih saklanır", async () => {
    const { unmount } = render(Sidebar);
    const toggle = screen.getByRole("button", { name: "Komutlar" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("button", { name: "Yeni komut" })).toBeTruthy();
    await fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: "Yeni komut" })).toBeNull();
    expect(localStorage.getItem("xaxa.snippetsOpen")).toBe("0");
    unmount();
    render(Sidebar);
    expect(screen.getByRole("button", { name: "Komutlar" }).getAttribute("aria-expanded")).toBe("false");
  });
});

describe("Sidebar — erişilebilirlik", () => {
  it("erişilebilirlik: tüm denetimlerin erişilebilir adı var (liste, menü ve silme onayı açıkken)", async () => {
    const { container } = render(Sidebar);
    expectAccessibleNames(container);
    await fireEvent.contextMenu(screen.getByText("web-1"));
    expectAccessibleNames(document.body);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Sil" }));
    expectAccessibleNames(document.body);
  });
});

describe("Sidebar — UX iyileştirmeleri", () => {
  it("arama yaparken daraltılmış gruplar zorla açılır, arama silinince daraltılmış kalır", async () => {
    render(Sidebar);
    const header = within(nav()).getByRole("button", { name: /Üretim/ });
    await fireEvent.click(header);
    expect(within(nav()).queryByRole("button", { name: /^web-1/ })).toBeNull();

    const search = screen.getByRole("searchbox", { name: "Oturumlarda ara" });
    await fireEvent.input(search, { target: { value: "web" } });
    expect(profileButton("web-1")).toBeTruthy();

    await fireEvent.input(search, { target: { value: "" } });
    expect(within(nav()).queryByRole("button", { name: /^web-1/ })).toBeNull();
  });

  it("canlı bağlantı durumu noktası: bağlıysa yeşil, bağlanıyorsa yanıp sönen kehribar", () => {
    app.connections = {
      c1: { label: "web-1", profileId: "p1", status: "connected" },
      c2: { label: "db-1", profileId: "p2", status: "connecting" },
    };
    render(Sidebar);
    const connectedDot = profileButton("web-1").querySelector("[data-status='connected']") as HTMLElement;
    expect(connectedDot).toBeTruthy();
    expect(connectedDot.className).toContain("bg-success");

    const connectingDot = profileButton("db-1").querySelector("[data-status='connecting']") as HTMLElement;
    expect(connectingDot).toBeTruthy();
    expect(connectingDot.className).toContain("bg-warning");
    expect(connectingDot.className).toContain("animate-pulse");

    expect(profileButton("nas").querySelector("[data-status]")).toBeNull();
  });

  it("ProxyJump ayarlı profilde Jump rozeti ve açıklama gösterir", () => {
    app.profiles = [
      prof({ id: "p1", name: "bastion", host: "192.0.2.1" }),
      prof({ id: "p2", name: "internal", host: "192.0.2.2", jumpProfileId: "p1" }),
    ];
    render(Sidebar);
    const badge = within(profileButton("internal")).getByText("Atlama");
    expect(badge.getAttribute("title")).toContain("bastion");
    expect(within(profileButton("bastion")).queryByText("Atlama")).toBeNull();
  });

  it("tek tıklama satırı seçer (vurgular), eylem düğmeleri overlay olarak konumlanır", async () => {
    render(Sidebar);
    const btn = profileButton("web-1");
    const li = btn.closest("li") as HTMLElement;
    expect(li.hasAttribute("data-selected")).toBe(false);
    await fireEvent.click(btn);
    expect(li.getAttribute("data-selected")).toBe("true");
    expect(li.className).toContain("bg-accent-soft");
    expect(app.tabs).toHaveLength(0);
    const actions = li.querySelector("div.absolute");
    expect(actions?.className).toContain("inset-e-1");
  });

  it("daraltılan gruplar ve Yerel terminal durumu localStorage'a kaydedilir", async () => {
    const { unmount } = render(Sidebar);
    await fireEvent.click(within(nav()).getByRole("button", { name: /Üretim/ }));
    await fireEvent.click(screen.getByRole("button", { name: "Yerel terminal" }));
    expect(JSON.parse(localStorage.getItem("xaxa.sidebarCollapsed")!)).toEqual({ Üretim: true });
    expect(localStorage.getItem("xaxa.shellsOpen")).toBe("0");

    unmount();
    render(Sidebar);
    expect(within(nav()).getByRole("button", { name: /Üretim/ }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByRole("button", { name: "Yerel terminal" }).getAttribute("aria-expanded")).toBe("false");
  });

  it("kenar çubuğu genişliği sürüklenerek 200-420px arasında ayarlanır ve saklanır", async () => {
    const { container, unmount } = render(Sidebar);
    const aside = container.querySelector("aside") as HTMLElement;
    expect(aside.style.width).toBe("256px");

    const sep = screen.getByRole("separator", { name: "Kenar çubuğunu yeniden boyutlandır" });
    await fireEvent.pointerDown(sep, { clientX: 256 });
    await fireEvent.pointerMove(window, { clientX: 320 });
    await fireEvent.pointerUp(window);
    expect(aside.style.width).toBe("320px");
    expect(localStorage.getItem("xaxa.sidebarWidth")).toBe("320");

    // Üst sınır (420px) ve alt sınır (200px)
    await fireEvent.pointerDown(sep, { clientX: 320 });
    await fireEvent.pointerMove(window, { clientX: 600 });
    await fireEvent.pointerUp(window);
    expect(aside.style.width).toBe("420px");

    await fireEvent.pointerDown(sep, { clientX: 420 });
    await fireEvent.pointerMove(window, { clientX: 100 });
    await fireEvent.pointerUp(window);
    expect(aside.style.width).toBe("200px");

    unmount();
    const { container: c2 } = render(Sidebar);
    expect((c2.querySelector("aside") as HTMLElement).style.width).toBe("200px");

    // Çift tıklama varsayılana (256px) döndürür
    await fireEvent.dblClick(screen.getByRole("separator", { name: "Kenar çubuğunu yeniden boyutlandır" }));
    expect((c2.querySelector("aside") as HTMLElement).style.width).toBe("256px");
  });
});

describe("Sidebar — favoriler, renk ve seri port", () => {
  it("favoriler en üstte ayrı grup; renk etiketi ekran okuyucuya söylenir; menüden favori değişir", async () => {
    app.profiles = [{ ...app.profiles[3], favorite: true, color: "red" }, ...app.profiles.slice(0, 3)];
    render(Sidebar);
    const headers = screen.getAllByRole("button", { expanded: true }).map((b) => b.textContent?.trim());
    expect(headers[0]).toMatch(/^Favoriler/);
    expect(screen.getAllByText("Kırmızı (canlı)").length).toBeGreaterThan(0);
    await fireEvent.contextMenu(screen.getAllByText("nas")[0]);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Favorilerden çıkar" }));
    await flush();
    expect(ipc.argsOf("profile_save")[0].profile).toMatchObject({ id: "p4", favorite: false, color: "red" });
  });

  it("seri port diyaloğu portları listeler ve seçilen hızla sekme açar", async () => {
    ipc = mockApi({ serial_ports: () => ["/dev/ttyACM0"], profiles_list: () => saved });
    render(Sidebar);
    await fireEvent.click(screen.getByRole("button", { name: "Seri port…" }));
    await flush();
    expect((screen.getByLabelText("Aygıt") as HTMLInputElement).value).toBe("/dev/ttyACM0");
    await fireEvent.change(screen.getByLabelText("Baud hızı"), { target: { value: "9600" } });
    await fireEvent.click(screen.getByRole("button", { name: "Aç" }));
    expect(app.tabs.at(-1)).toMatchObject({ kind: "serial", serial: { port: "/dev/ttyACM0", baud: 9600 } });
  });
});

describe("Sidebar — çoklu seçim ve gruplama", () => {
  const isSel = (name: string) => profileButton(name).closest("li")!.hasAttribute("data-selected");
  const selectedNames = () => ["test-box", "db-1", "web-1", "nas"].filter(isSel);
  const header = (name: RegExp) => within(nav()).getByRole("button", { name });
  const saves = () => ipc.argsOf("profile_save").map((a) => a.profile as Record<string, unknown>);

  it("Ctrl ile tek tek, Shift ile görünür sırada aralık seçer; Esc çoklu seçimi temizler; sayaç duyurulur", async () => {
    render(Sidebar);
    await fireEvent.click(profileButton("test-box"));
    await fireEvent.click(profileButton("web-1"), { shiftKey: true });
    expect(selectedNames()).toEqual(["test-box", "db-1", "web-1"]);
    expect(screen.getByText("3 seçili").closest("[aria-live='polite']")).toBeTruthy();
    await fireEvent.click(profileButton("db-1"), { ctrlKey: true });
    expect(selectedNames()).toEqual(["test-box", "web-1"]);
    await fireEvent.click(profileButton("nas"), { ctrlKey: true });
    expect(selectedNames()).toEqual(["test-box", "web-1", "nas"]);
    await fireEvent.keyDown(profileButton("nas"), { key: "Escape" });
    expect(selectedNames()).toEqual([]);
    expect(screen.queryByText(/seçili$/)).toBeNull();
    // Düz tıklama tek seçime döner
    await fireEvent.click(profileButton("web-1"), { ctrlKey: true });
    await fireEvent.click(profileButton("nas"), { ctrlKey: true });
    await fireEvent.click(profileButton("db-1"));
    expect(selectedNames()).toEqual(["db-1"]);
  });

  it("Shift+ok seçimi genişletir, Ctrl+A görünür tüm satırları seçer, temizle düğmesi seçimi kaldırır", async () => {
    render(Sidebar);
    await fireEvent.click(profileButton("db-1"));
    await fireEvent.keyDown(profileButton("db-1"), { key: "ArrowDown", shiftKey: true });
    expect(selectedNames()).toEqual(["db-1", "web-1"]);
    expect(document.activeElement).toBe(profileButton("web-1"));
    await fireEvent.keyDown(profileButton("web-1"), { key: "ArrowDown", shiftKey: true });
    expect(selectedNames()).toEqual(["db-1", "web-1", "nas"]);
    await fireEvent.keyDown(profileButton("nas"), { key: "ArrowUp", shiftKey: true });
    expect(selectedNames()).toEqual(["db-1", "web-1"]);
    await fireEvent.keyDown(profileButton("web-1"), { key: "a", code: "KeyA", ctrlKey: true });
    expect(selectedNames()).toEqual(["test-box", "db-1", "web-1", "nas"]);
    await fireEvent.click(screen.getByRole("button", { name: "Seçimi temizle" }));
    expect(selectedNames()).toEqual([]);
  });

  it("çoklu seçimde bağlam menüsü toplu işlemleri gösterir; Gruba taşı seçilenleri sırayla kaydeder", async () => {
    render(Sidebar);
    await fireEvent.click(profileButton("db-1"));
    await fireEvent.click(profileButton("nas"), { ctrlKey: true });
    await fireEvent.contextMenu(screen.getByText("nas"));
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem").map((b) => b.textContent?.trim());
    expect(items).toEqual(["Gruba taşı…", "Gruptan çıkar", "Sil (2)"]);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Gruba taşı…" }));
    const dlg = screen.getByRole("dialog", { name: "Gruba taşı" });
    const box = within(dlg).getByRole("combobox", { name: "Grup" });
    await fireEvent.input(box, { target: { value: "de" } });
    await fireEvent.keyDown(box, { key: "Enter" });
    expect((box as HTMLInputElement).value).toBe("Dev");
    await fireEvent.click(within(dlg).getByRole("button", { name: "Taşı" }));
    await flush();
    expect(saves().map((p) => [p.id, p.group])).toEqual([
      ["p2", "Dev"],
      ["p4", "Dev"],
    ]);
    // Kasa alanları gönderilmez: kayıtlı parola etkilenmez
    for (const p of saves()) expect(p).not.toHaveProperty("hasSecret");
    expect(ipc.called("profiles_list")).toBe(true);
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["success", "2 oturum taşındı"]]);
  });

  it("aramayla gizlenen seçili profiller toplu işleme girmez", async () => {
    render(Sidebar);
    await fireEvent.click(profileButton("db-1"));
    await fireEvent.click(profileButton("nas"), { ctrlKey: true });
    await fireEvent.click(profileButton("web-1"), { ctrlKey: true });
    await fireEvent.input(screen.getByRole("searchbox", { name: "Oturumlarda ara" }), { target: { value: "-1" } });
    expect(screen.getByText("2 seçili")).toBeTruthy();
    await fireEvent.contextMenu(screen.getByText("web-1"));
    expect(screen.getByRole("menuitem", { name: "Sil (2)" })).toBeTruthy();
  });

  it("toplu silme onayı sayıyı gösterir ve hepsini siler", async () => {
    render(Sidebar);
    await fireEvent.click(profileButton("db-1"));
    await fireEvent.click(profileButton("nas"), { ctrlKey: true });
    await fireEvent.contextMenu(screen.getByText("db-1"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Sil (2)" }));
    const dlg = screen.getByRole("dialog", { name: "Oturumları sil" });
    expect(within(dlg).getByText(/^2 oturum/)).toBeTruthy();
    await fireEvent.click(within(dlg).getByRole("button", { name: "Sil" }));
    await flush();
    expect(ipc.argsOf("profile_delete")).toEqual([{ id: "p2" }, { id: "p4" }]);
    expect(ipc.called("secret_clear")).toBe(false);
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["success", "2 oturum silindi"]]);
  });

  it("toplu silmede atlama sunucusu onu kullananlardan sonra silinir", async () => {
    // Zincir nas → db-1 → web-1: web-1 en son, db-1 nas'tan sonra silinmeli
    app.profiles = app.profiles.map((p) =>
      p.id === "p4" ? { ...p, jumpProfileId: "p2" } : p.id === "p2" ? { ...p, jumpProfileId: "p1" } : p,
    );
    render(Sidebar);
    await fireEvent.click(profileButton("web-1"));
    await fireEvent.click(profileButton("db-1"), { ctrlKey: true });
    await fireEvent.click(profileButton("nas"), { ctrlKey: true });
    await fireEvent.contextMenu(screen.getByText("web-1"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Sil (3)" }));
    await fireEvent.click(within(screen.getByRole("dialog", { name: "Oturumları sil" })).getByRole("button", { name: "Sil" }));
    await flush();
    expect(ipc.argsOf("profile_delete")).toEqual([{ id: "p4" }, { id: "p2" }, { id: "p1" }]);
  });

  it("grup başlığı menüsü: yeniden adlandırma boş adı reddeder, gruptaki tüm profilleri kaydeder", async () => {
    render(Sidebar);
    // Grupsuz başlığının menüsü yok
    await fireEvent.contextMenu(header(/^Grupsuz/));
    expect(screen.queryByRole("menu")).toBeNull();
    await fireEvent.keyDown(header(/^Üretim/), { key: "F10", shiftKey: true });
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem").map((b) => b.textContent?.trim());
    expect(items).toEqual(["Grubu yeniden adlandır", "Grubu kaldır"]);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Grubu yeniden adlandır" }));
    const dlg = screen.getByRole("dialog", { name: "Grubu yeniden adlandır" });
    const input = within(dlg).getByLabelText("Grup adı") as HTMLInputElement;
    expect(input.value).toBe("Üretim");
    await fireEvent.input(input, { target: { value: "  " } });
    expect(within(dlg).getByText("Grup adı gerekli")).toBeTruthy();
    expect((within(dlg).getByRole("button", { name: "Kaydet" }) as HTMLButtonElement).disabled).toBe(true);
    // Var olan grupla birleştirmeye izin verilir
    await fireEvent.input(input, { target: { value: "Dev" } });
    await fireEvent.click(within(dlg).getByRole("button", { name: "Kaydet" }));
    await flush();
    expect(saves().map((p) => [p.id, p.group])).toEqual([
      ["p1", "Dev"],
      ["p2", "Dev"],
    ]);
    expect(toasts.map((t) => t.message)).toEqual(['Grup "Dev" olarak yeniden adlandırıldı']);
  });

  it("Grubu kaldır onaydan sonra profilleri grupsuz bırakır, silmez", async () => {
    render(Sidebar);
    await fireEvent.contextMenu(header(/^Dev/));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Grubu kaldır" }));
    const dlg = screen.getByRole("dialog", { name: "Grubu kaldır" });
    await fireEvent.click(within(dlg).getByRole("button", { name: "Grubu kaldır" }));
    await flush();
    expect(saves().map((p) => [p.id, p.group])).toEqual([["p3", null]]);
    expect(ipc.called("profile_delete")).toBe(false);
  });

  it("seçili satırlar grup başlığına sürüklenince taşınır; Favoriler başlığı bırakma hedefi değil", async () => {
    app.profiles[0].favorite = true;
    render(Sidebar);
    await fireEvent.click(profileButton("db-1"));
    await fireEvent.click(profileButton("nas"), { ctrlKey: true });
    const dev = header(/^Dev/);
    await fireEvent.pointerDown(profileButton("nas"), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    await fireEvent.pointerMove(dev, { clientX: 10, clientY: 60, pointerId: 1, buttons: 1 });
    expect(dev.className).toContain("bg-accent-soft");
    expect(header(/^Favoriler/).hasAttribute("data-drop-group")).toBe(false);
    await fireEvent.pointerUp(dev, { clientX: 10, clientY: 60, pointerId: 1 });
    await flush();
    expect(saves().map((p) => [p.id, p.group])).toEqual([
      ["p2", "Dev"],
      ["p4", "Dev"],
    ]);
  });

  describe("iç içe gruplar", () => {
    beforeEach(() => {
      app.profiles = [
        prof({ id: "a", name: "db", group: "Staging/DB" }),
        prof({ id: "b", name: "cache", group: "Staging / Cache" }),
        prof({ id: "c", name: "lb", group: "Staging" }),
        prof({ id: "d", name: "ext", group: "Stagingx" }),
      ];
    });
    const headerNames = () =>
      [...nav().querySelectorAll("button[aria-expanded]")].map((b) => b.textContent?.replace(/\s+/g, " ").trim());

    it("alt gruplar üst grubun altında girintili; üst başlık toplam sayıyı gösterir; kapanınca alt gruplar da gizlenir", async () => {
      render(Sidebar);
      expect(headerNames()).toEqual(["Staging 3", "Cache 1", "DB 1", "Stagingx 1"]);
      expect(header(/^DB/).getAttribute("title")).toBe("Staging/DB");
      expect(header(/^DB/).style.paddingInlineStart).toBe("1.125rem");
      expect(header(/^DB/).dataset.dropGroup).toBe("Staging/DB");
      await fireEvent.click(header(/^Staging 3/));
      expect(headerNames()).toEqual(["Staging 3", "Stagingx 1"]);
      expect(visibleNames()).toEqual(["ext"]);
    });

    it("yeniden adlandırma alt grupların önekini de değiştirir", async () => {
      render(Sidebar);
      await fireEvent.contextMenu(header(/^Staging 3/));
      await fireEvent.click(screen.getByRole("menuitem", { name: "Grubu yeniden adlandır" }));
      const dlg = screen.getByRole("dialog", { name: "Grubu yeniden adlandır" });
      await fireEvent.input(within(dlg).getByLabelText("Grup adı"), { target: { value: "Test" } });
      await fireEvent.click(within(dlg).getByRole("button", { name: "Kaydet" }));
      await flush();
      expect(saves().map((p) => [p.id, p.group])).toEqual([
        ["a", "Test/DB"],
        ["b", "Test/Cache"],
        ["c", "Test"],
      ]);
    });

    it("grubu kaldırmak alt grupları da grupsuz bırakır ve onay metni bunu söyler", async () => {
      render(Sidebar);
      await fireEvent.contextMenu(header(/^Staging 3/));
      await fireEvent.click(screen.getByRole("menuitem", { name: "Grubu kaldır" }));
      const dlg = screen.getByRole("dialog", { name: "Grubu kaldır" });
      expect(dlg.textContent).toContain("alt grupları");
      await fireEvent.click(within(dlg).getByRole("button", { name: "Grubu kaldır" }));
      await flush();
      expect(saves().map((p) => [p.id, p.group])).toEqual([
        ["a", null],
        ["b", null],
        ["c", null],
      ]);
    });
  });

  it("sıralama: Son kullanılan seçilince son kullanılanlar önde; seçim saklanır", async () => {
    app.recent = ["p1"];
    const { unmount } = render(Sidebar);
    const sort = screen.getByRole("combobox", { name: "Oturum sıralaması" }) as HTMLSelectElement;
    expect(sort.value).toBe("name");
    expect(visibleNames()).toEqual(["test-box", "db-1", "web-1", "nas"]);
    await fireEvent.change(sort, { target: { value: "recent" } });
    expect(localStorage.getItem("xaxa.sidebarSort")).toBe("recent");
    // Gruplar ada göre kalır; grup içinde son kullanılan önde
    expect(visibleNames()).toEqual(["test-box", "web-1", "db-1", "nas"]);
    unmount();
    render(Sidebar);
    expect((screen.getByRole("combobox", { name: "Oturum sıralaması" }) as HTMLSelectElement).value).toBe("recent");
  });
});

