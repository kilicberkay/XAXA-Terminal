// Sekme geri yükleme (xaxa.session) ve otomatik yeniden bağlanma
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import type { ConnectResult, Profile } from "./api";
import { deferred, disposeApp, loadApp, settle, type AppCtx } from "./test-utils";

const SESSION = "xaxa.session";
let a: AppCtx;

const prof = (id: string): Profile => ({
  id,
  name: `Sunucu ${id}`,
  group: null,
  host: `${id}.example`,
  port: 22,
  username: "root",
  auth: "password",
  keyPath: null,
  jumpProfileId: null,
  hasSecret: true,
});

beforeEach(async () => {
  localStorage.clear();
  vi.useFakeTimers();
  a = await loadApp();
});
afterEach(async () => {
  await disposeApp(a);
  clearMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const tab = (i = -1) => a.app.tabs.at(i)!;
const saved = () => JSON.parse(localStorage.getItem(SESSION) ?? "null");
/** Effect'leri çalıştırır ve debounce süresini geçirir */
async function persist(ms = 500) {
  a.flushSync();
  await vi.advanceTimersByTimeAsync(ms);
}
/** Kasa açılışı: profiller yüklenir, geri yükleme biter */
async function unlock(profiles: Profile[] = []) {
  a.io.handlers.profiles_list = () => profiles;
  await a.vaultOpened();
  await settle();
}

describe("oturum kaydı (xaxa.session)", () => {
  it("geri yükleme bitmeden yazılmaz (boş liste önceki oturumu ezmesin)", async () => {
    localStorage.setItem(SESSION, JSON.stringify({ tabs: [], active: -1, isaret: 1 }));
    a.openLocal(null);
    await persist(2000);
    expect(saved().isaret).toBe(1);
  });

  it("500 ms debounce ile yazılır; her değişiklik süreyi yeniden başlatır", async () => {
    await unlock();
    await persist();
    expect(saved()).toEqual({ tabs: [], active: -1 });
    a.openLocal(null);
    await persist(300);
    a.openLocal({ id: "/bin/zsh", name: "zsh", path: "/bin/zsh", args: [] });
    await persist(300);
    expect(saved().tabs).toHaveLength(0);
    await persist(200);
    expect(saved().tabs).toHaveLength(2);
  });

  it("beforeunload bekleyen kaydı hemen yazar", async () => {
    await unlock();
    await persist();
    a.openLocal(null);
    a.flushSync();
    dispatchEvent(new Event("beforeunload"));
    expect(saved().tabs).toHaveLength(1);
  });

  it("yalnızca profil kimliği ve kabuk yolu saklanır; hızlı bağlantı atlanır; sıra ve etkin sekme korunur", async () => {
    await unlock([prof("p1")]);
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    a.openLocal({ id: "/bin/zsh", name: "zsh", path: "/bin/zsh", args: [] });
    a.splitPane(tab(), "col");
    a.toggleSidePanel(tab());
    a.quickConnect("root@gizli.example");
    await settle();
    await a.openProfile(prof("p1"), "ssh");
    await a.openProfile(prof("p1"), "sftp");
    a.openForwards();
    a.moveTab(4, 0); // forwards, zsh, hızlı, ssh, sftp
    a.app.activeId = a.app.order[3]; // ssh
    await persist();
    expect(saved()).toEqual({
      tabs: [
        { kind: "forwards", shell: null, profileId: null, panes: 0, layout: { cols: 1, rows: 1 }, sidePanel: true },
        { kind: "local", shell: "/bin/zsh", profileId: null, panes: 2, layout: { cols: 1, rows: 2 }, sidePanel: false },
        { kind: "ssh", shell: null, profileId: "p1", panes: 1, layout: { cols: 1, rows: 1 }, sidePanel: true },
        { kind: "sftp", shell: null, profileId: "p1", panes: 0, layout: { cols: 1, rows: 1 }, sidePanel: true },
      ],
      active: 2,
    });
    const raw = localStorage.getItem(SESSION)!;
    expect(raw).not.toContain("example");
    expect(raw).not.toContain("root");
  });

  it("etkin sekme hızlı bağlantıysa active -1", async () => {
    await unlock();
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    a.openLocal(null);
    a.quickConnect("u@h");
    await settle();
    await persist();
    expect(saved()).toMatchObject({ active: -1 });
    expect(saved().tabs).toHaveLength(1);
  });

  it("ayar kapatılınca kayıt silinir ve yazılmaz; açılınca yeniden yazılır", async () => {
    await unlock();
    a.openLocal(null);
    await persist();
    expect(saved()).not.toBeNull();
    a.settings.restoreTabs = false;
    a.flushSync();
    expect(localStorage.getItem(SESSION)).toBeNull();
    a.openLocal(null);
    await persist(1000);
    dispatchEvent(new Event("beforeunload"));
    expect(localStorage.getItem(SESSION)).toBeNull();
    a.settings.restoreTabs = true;
    await persist();
    expect(saved().tabs).toHaveLength(2);
  });

  it("ayar kapatılınca bekleyen kayıt da iptal edilir", async () => {
    await unlock();
    a.openLocal(null);
    a.flushSync();
    a.settings.restoreTabs = false;
    await persist(1000);
    dispatchEvent(new Event("beforeunload"));
    expect(localStorage.getItem(SESSION)).toBeNull();
  });
});

describe("geri yükleme", () => {
  function store(tabs: unknown[], active = -1) {
    localStorage.setItem(SESSION, JSON.stringify({ tabs, active }));
  }

  it("sekmeler sırayla açılır; silinmiş profil, hızlı bağlantı, geçersiz kayıtlar atlanır", async () => {
    store(
      [
        { kind: "local", shell: "/bin/zsh", panes: 1 },
        { kind: "local", shell: "/opt/fish/bin/fish", panes: 1 },
        { kind: "local", shell: "C:\\Windows\\System32\\cmd.exe" },
        { kind: "local", shell: "" },
        { kind: "ssh", profileId: "p1", panes: 3, orientation: "col", sidePanel: false },
        { kind: "ssh", profileId: "silinmis", panes: 1 },
        { kind: "ssh", profileId: null, panes: 1 },
        { kind: "sftp", profileId: "p1", sidePanel: false },
        { kind: "forwards" },
        { kind: "bilinmeyen" },
        null,
        "metin",
      ],
      4,
    );
    a.app.shells = [{ id: "/bin/zsh", name: "Zsh", path: "/bin/zsh", args: [] }];
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    await unlock([prof("p1")]);
    expect(a.app.tabs.map((t) => [t.kind, t.title, t.shell])).toEqual([
      ["local", "Zsh", "/bin/zsh"],
      ["local", "fish", "/opt/fish/bin/fish"],
      ["local", "cmd.exe", "C:\\Windows\\System32\\cmd.exe"],
      ["local", "Yerel terminal", null],
      ["ssh", "Sunucu p1", null],
      ["sftp", "SFTP: Sunucu p1", null],
      ["forwards", "Port yönlendirme", null],
    ]);
    const ssh = tab(4);
    expect(ssh).toMatchObject({ layout: { cols: 1, rows: 3 }, sidePanel: false, connId: "c1" });
    expect(ssh.panes).toHaveLength(3);
    expect(tab(5)).toMatchObject({ sidePanel: false, connId: "c1" });
    expect(a.io.of("ssh_connect")).toHaveLength(1); // SFTP açık bağlantıyı kullandı
    expect(a.app.activeId).toBe(ssh.id);
  });

  it.each([
    [99, 4],
    [0, 1],
    [-3, 1],
    [2.7, 2],
    ["abc", 1],
    [null, 1],
  ])("bölme sayısı %j → %d; yön yalnızca row/col", async (panes, n) => {
    store([{ kind: "local", shell: null, panes, orientation: "diagonal", sidePanel: "evet" }]);
    await unlock();
    expect(tab().panes).toHaveLength(n);
    expect(new Set(tab().panes.map((p) => p.id)).size).toBe(n);
    expect(tab()).toMatchObject({ layout: { cols: n, rows: 1 }, sidePanel: true });
  });

  it.each([
    [{ cols: 2, rows: 2, main: true }, 3, { cols: 2, rows: 2, main: true }, 3],
    [{ cols: 3, rows: 3 }, 9, { cols: 3, rows: 3 }, 9],
    [{ cols: 3, rows: 3 }, 4, { cols: 3, rows: 2 }, 4],
    [{ cols: 2, rows: 2 }, 7, { cols: 2, rows: 2 }, 7], // fazlası gizli
    [{ cols: 1, rows: 1 }, 20, { cols: 1, rows: 1 }, 9],
    [{ cols: 5, rows: 1 }, 2, { cols: 2, rows: 1 }, 2],
    [{ cols: 3, rows: 2, main: true }, 2, { cols: 2, rows: 1 }, 2],
    [{ cols: "2", rows: 2 }, 2, { cols: 2, rows: 1 }, 2],
  ])("düzen %j, %d bölme → %j, %d bölme", async (layout, panes, want, n) => {
    store([{ kind: "local", shell: null, panes, layout, sidePanel: true }]);
    await unlock();
    expect(tab().layout).toEqual(want);
    expect(tab().panes).toHaveLength(n);
  });

  it("WSL dağıtımı kimliğiyle geri yüklenir; eski kayıttaki yol argümansız kabukla eşleşir", async () => {
    const wsl = "C:\\Windows\\System32\\wsl.exe";
    store([
      { kind: "local", shell: "wsl:Debian", panes: 1 },
      { kind: "local", shell: wsl, panes: 1 }, // eski kayıt: yalnızca yol
    ]);
    a.app.shells = [
      { id: "wsl:Debian", name: "Debian", path: wsl, args: ["-d", "Debian", "--cd", "~"] },
      { id: wsl, name: "wsl", path: wsl, args: [] },
    ];
    await unlock();
    expect(a.app.tabs.map((t) => [t.title, t.shell])).toEqual([
      ["Debian", "wsl:Debian"],
      ["wsl", wsl],
    ]);
  });

  it("bölme kaynakları saklanır ve geri yüklenir; SSH bölmesi sekmeden sonra bağlanır, silinmiş profil sekmenin kaynağına düşer", async () => {
    const debian = { id: "wsl:Debian", name: "Debian", path: "wsl.exe", args: [] };
    a.app.shells = [debian];
    await unlock([prof("p1")]);
    a.openLocal(null);
    a.launchInNewPane(tab(), { kind: "local", shell: debian });
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    await a.launchInNewPane(tab(), { kind: "ssh", profile: prof("p1") });
    await persist();
    const raw = saved().tabs[0];
    expect(raw.sources).toEqual([null, { kind: "local", shell: "wsl:Debian" }, { kind: "ssh", profileId: "p1" }]);
    expect(JSON.stringify(raw)).not.toContain("example");

    await disposeApp(a);
    a = await loadApp();
    store([{ ...raw, sources: [null, { kind: "local", shell: "wsl:Debian" }, { kind: "ssh", profileId: "p1" }, { kind: "ssh", profileId: "yok" }], panes: 4, layout: { cols: 2, rows: 2 } }]);
    a.app.shells = [debian];
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    await unlock([prof("p1")]);
    const t = tab();
    expect(t.panes.map((p) => p.source?.kind ?? null)).toEqual([null, "local", "ssh", null]);
    expect(t.panes[2]).toMatchObject({ connecting: false, source: { connId: "c2", profileId: "p1" } });
  });

  it("yeniden adlandırılan sekmenin adı saklanır ve geri yüklenir; adlandırılmamışsa saklanmaz", async () => {
    await unlock([prof("p1")]);
    a.openLocal(null);
    a.openLocal(null);
    a.renameTab(tab(0).id, "  derleme  ");
    await persist();
    const raw = saved().tabs;
    expect(raw[0].title).toBe("derleme");
    expect(raw[1]).not.toHaveProperty("title");

    await disposeApp(a);
    a = await loadApp();
    store([...raw, { kind: "local", shell: null, panes: 1, title: 42 }, { kind: "local", shell: null, panes: 1, title: "   " }]);
    await unlock();
    expect(a.app.tabs.map((t) => [t.title === "derleme", !!t.renamed])).toEqual([
      [true, true],
      [false, false],
      [false, false],
      [false, false],
    ]);
  });

  it("bozuk kaynak kaydı yok sayılır", async () => {
    store([{ kind: "local", shell: null, panes: 2, layout: { cols: 2, rows: 1 }, sources: [{ kind: "ssh" }, "x"] }]);
    await unlock();
    expect(tab().panes.map((p) => p.source ?? null)).toEqual([null, null]);
  });

  it("seri port sekmesi aygıt ve hızla saklanır; aygıt takılı değilse geri yüklenmez", async () => {
    await unlock();
    a.openSerial("/dev/ttyUSB0", 115200);
    await persist();
    expect(saved().tabs).toEqual([expect.objectContaining({ kind: "serial", serial: { port: "/dev/ttyUSB0", baud: 115200 } })]);

    for (const [ports, expected] of [
      [["/dev/ttyUSB0"], 1],
      [[], 0],
    ] as const) {
      await disposeApp(a);
      a = await loadApp();
      localStorage.setItem(
        SESSION,
        JSON.stringify({ tabs: [{ kind: "serial", shell: null, profileId: null, panes: 1, orientation: "row", sidePanel: true, serial: { port: "/dev/ttyUSB0", baud: 9600 } }], active: 0 }),
      );
      a.io.handlers.serial_ports = () => [...ports];
      await unlock();
      expect(a.app.tabs.map((t) => [t.kind, t.serial?.baud])).toEqual(expected ? [["serial", 9600]] : []);
    }
  });

  it("bağlantılar sırayla kurulur: önceki bitmeden sonraki diyalog/bağlantı başlamaz", async () => {
    store([
      { kind: "ssh", profileId: "p1", panes: 1 },
      { kind: "ssh", profileId: "p2", panes: 1 },
    ]);
    const pending: ReturnType<typeof deferred<ConnectResult>>[] = [];
    a.io.handlers.ssh_connect = () => {
      const d = deferred<ConnectResult>();
      pending.push(d);
      return d.promise;
    };
    await unlock([prof("p1"), prof("p2")]);
    expect(pending).toHaveLength(1);
    expect(a.io.of("ssh_connect")[0].req).toMatchObject({ profileId: "p1" });
    pending[0].resolve({ status: "connected", connId: "c1" });
    await settle();
    expect(pending).toHaveLength(2);
    expect(a.io.of("ssh_connect")[1].req).toMatchObject({ profileId: "p2" });
    pending[1].resolve({ status: "connected", connId: "c2" });
    await settle();
    expect(a.app.tabs.map((t) => t.connId)).toEqual(["c1", "c2"]);
  });

  it("iptal edilen bağlantının sekmesi kapanır, sonrakiyle devam edilir; etkin sekme kapandıysa değişmez", async () => {
    store(
      [
        { kind: "ssh", profileId: "p1", panes: 1 },
        { kind: "local", shell: null, panes: 1 },
      ],
      0,
    );
    a.io.handlers.ssh_connect = () => ({ status: "needSecret", kind: "password", hop: "target" });
    await unlock([prof("p1")]);
    expect(a.prompt.current).toMatchObject({ type: "secret" });
    expect(a.app.tabs).toHaveLength(1);
    a.answer(a.prompt.current!, null);
    await settle();
    expect(a.app.tabs.map((t) => t.kind)).toEqual(["local"]);
    expect(a.app.activeId).toBe(tab().id);
  });

  it("geri yükleme kilitle yarıda kalırsa açılışta kaldığı yerden sürer; açılmış sekmeler yinelenmez", async () => {
    store([
      { kind: "ssh", profileId: "p1", panes: 1 },
      { kind: "local", shell: null, panes: 1 },
    ]);
    const d = deferred<ConnectResult>();
    a.io.handlers.ssh_connect = () => d.promise;
    await unlock([prof("p1")]);
    a.vaultLocked();
    d.resolve({ status: "connected", connId: "c1" });
    await settle();
    expect(a.app.tabs.map((t) => t.kind)).toEqual(["ssh"]);
    await unlock([prof("p1")]);
    expect(a.app.tabs.map((t) => t.kind)).toEqual(["ssh", "local"]);
    expect(a.io.of("ssh_connect")).toHaveLength(1);
  });

  it("geri yükleme kabuk listesini bekler (varsayılan/WSL kabuk adı boş listeyle çözülmez)", async () => {
    const debian = { id: "wsl:Debian", name: "Debian", path: "wsl.exe", args: ["-d", "Debian"] };
    const d = deferred<(typeof debian)[]>();
    a.io.handlers.local_shells = () => d.promise;
    void a.loadShells();
    store([{ kind: "local", shell: "wsl:Debian", panes: 1 }]);
    await unlock();
    expect(a.app.tabs).toHaveLength(0);
    d.resolve([debian]);
    await settle();
    expect(tab()).toMatchObject({ title: "Debian", shell: "wsl:Debian" });
  });

  it("yalnızca bu çalıştırmadaki ilk kilit açılışında", async () => {
    store([{ kind: "local", shell: null, panes: 1 }]);
    await unlock();
    expect(a.app.tabs).toHaveLength(1);
    a.vaultLocked();
    store([{ kind: "local", shell: null, panes: 1 }, { kind: "forwards" }]);
    await unlock();
    expect(a.app.tabs).toHaveLength(1);
  });

  it("ayar kapalıysa geri yüklenmez ve kayıt silinir", async () => {
    localStorage.setItem("xaxa.settings", JSON.stringify({ restoreTabs: false }));
    store([{ kind: "local", shell: null, panes: 1 }]);
    a = await loadApp();
    await unlock();
    a.flushSync();
    expect(a.app.tabs).toEqual([]);
    expect(localStorage.getItem(SESSION)).toBeNull();
  });

  it.each([["{bozuk"], ['{"tabs": 5}'], ["null"], ['"metin"']])("bozuk kayıt %s: hiçbir şey açılmaz, kayıt yeniden başlar", async (raw) => {
    localStorage.setItem(SESSION, raw);
    await unlock();
    expect(a.app.tabs).toEqual([]);
    a.openLocal(null);
    await persist();
    expect(saved().tabs).toHaveLength(1);
  });

  it("geçersiz active dizini yok sayılır", async () => {
    store([{ kind: "local", shell: null }, { kind: "forwards" }], 7);
    await unlock();
    expect(a.app.activeId).toBe(tab().id); // son açılan
  });
});

describe("otomatik yeniden bağlanma", () => {
  const BACKOFF = [2, 5, 10, 20, 30, 30];

  /** Bağlı SSH sekmesi; sonraki ssh_connect çağrıları `next` ile yanıtlanır */
  async function connectedTab(next: () => unknown = () => Promise.reject("ağ hatası")) {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    await a.openProfile(prof("p1"), "ssh");
    const t = tab();
    t.panes.forEach((p, i) => a.setPaneTerm(p, `t${i}`));
    a.io.handlers.ssh_connect = next;
    return t;
  }
  const attempts = () => a.io.of("ssh_connect").length - 1;

  it("2/5/10/20/30/30 sn aralıklarla 6 kez dener, sonra bırakır", async () => {
    vi.setSystemTime(0);
    const t = await connectedTab();
    a.handleSshClosed({ connId: "c1", reason: "Connection reset" });
    expect(a.RECONNECT_TRIES).toBe(6);
    let now = 0;
    for (const [i, sec] of BACKOFF.entries()) {
      expect(t.reconnect).toEqual({ attempt: i + 1, at: now + sec * 1000, offline: false });
      await vi.advanceTimersByTimeAsync(sec * 1000 - 1);
      expect(attempts()).toBe(i);
      await vi.advanceTimersByTimeAsync(1);
      await settle();
      now += sec * 1000;
      expect(attempts()).toBe(i + 1);
    }
    expect(t.reconnect).toBeNull();
    expect(t.connecting).toBe(false);
    expect(a.app.tabs).toHaveLength(1); // "Bağlantı koptu / Yeniden bağlan" görünür
    expect(a.tabStatus(t)).toBe("closed");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(attempts()).toBe(6);
  });

  it("denemeler diyalogsuz: gizli bilgi gönderilmez", async () => {
    await connectedTab();
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    await vi.advanceTimersByTimeAsync(2000);
    expect(a.io.of("ssh_connect")[1].req).toMatchObject({ profileId: "p1", secret: null, saveSecret: false, jumpSecret: null });
    expect(a.prompt.current).toBeNull();
  });

  it("ortak SSH ve SFTP sekmeleri aynı anda bir kez yeniden bağlanır", async () => {
    const pending = deferred<ConnectResult>();
    const sshTab = await connectedTab(() => pending.promise);
    await a.openProfile(prof("p1"), "sftp");
    const filesTab = tab();
    expect(filesTab.connId).toBe(sshTab.connId);
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    await vi.advanceTimersByTimeAsync(2000);
    expect(sshTab.connecting).toBe(true);

    const manual = a.connectTab(filesTab);
    await settle();
    expect(attempts()).toBe(1);
    pending.resolve({ status: "connected", connId: "c2" });
    await manual;
    await settle();
    expect(sshTab.connId).toBe("c2");
    expect(filesTab.connId).toBe("c2");
    expect(a.io.of("ssh_disconnect")).not.toContainEqual({ connId: "c2" });
  });

  it("yeniden bağlanırken erken kapanan oturumdan sonra sıradaki denemeye geçer", async () => {
    const pending = deferred<ConnectResult>();
    const t = await connectedTab(() => pending.promise);
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    await vi.advanceTimersByTimeAsync(2000);
    a.handleSshClosed({ connId: "c2", reason: "EOF" });
    pending.resolve({ status: "connected", connId: "c2" });
    await settle();
    expect(t.connId).toBe("c1");
    expect(t.reconnect?.attempt).toBe(2);

    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c3" });
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.connId).toBe("c3");
    expect(t.reconnect).toBeNull();
  });

  it("deneme sürerken connecting; başarıda bölmeler yeniden açılır", async () => {
    const d = deferred<ConnectResult>();
    const t = await connectedTab(() => d.promise);
    const keys = t.panes.map((p) => p.key);
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.connecting).toBe(true);
    expect(a.tabStatus(t)).toBe("connecting");
    expect(t.reconnect).toMatchObject({ attempt: 1, at: null, offline: false });
    d.resolve({ status: "connected", connId: "c2" });
    await settle();
    expect(t).toMatchObject({ connId: "c2", connecting: false, reconnect: null });
    expect(t.panes.map((p) => [p.key, p.termId])).toEqual(keys.map((k) => [k + 1, null]));
    expect(a.app.connections).toEqual({ c2: { label: "Sunucu p1", profileId: "p1", status: "connected" } });
    expect(a.io.of("ssh_disconnect")).toEqual([]); // eski bağlantı zaten kapalıydı
  });

  it("ikinci denemede başarı", async () => {
    let n = 0;
    const t = await connectedTab(() => (++n === 1 ? Promise.reject("ağ") : { status: "connected", connId: "c2" }));
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(t.reconnect).toMatchObject({ attempt: 2 });
    await vi.advanceTimersByTimeAsync(5000);
    await settle();
    expect(t).toMatchObject({ connId: "c2", reconnect: null });
  });

  it.each([
    ["needSecret", { status: "needSecret", kind: "password", hop: "target" }],
    ["authFailed", { status: "authFailed", message: "x", hop: "target" }],
    ["hostKeyChanged", { status: "hostKeyChanged", host: "h", port: 22, algorithm: "a", fingerprint: "f", previousFingerprint: "e" }],
    ["hostKeyUnknown", { status: "hostKeyUnknown", host: "h", port: 22, algorithm: "a", fingerprint: "f" }],
  ])("kullanıcı girdisi gerekince (%s) durur, diyalog açılmaz", async (_, res) => {
    const t = await connectedTab(() => res);
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(t.reconnect).toBeNull();
    expect(a.prompt.current).toBeNull();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(attempts()).toBe(1);
  });

  it("2FA isteyen sunucuda bekleyen oturum iptal edilir ve durur", async () => {
    const t = await connectedTab(() => ({ status: "needInteractive", pendingId: "pd", hop: "target", name: "", instructions: "", prompts: [] }));
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(a.io.of("ssh_auth_cancel")).toEqual([{ pendingId: "pd" }]);
    expect(t.reconnect).toBeNull();
  });

  it("Şimdi dene beklemeyi bitirir; sonraki bekleme sıradaki süreden devam eder", async () => {
    vi.setSystemTime(0);
    const t = await connectedTab();
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    await vi.advanceTimersByTimeAsync(100);
    a.reconnectNow(t);
    await settle();
    expect(attempts()).toBe(1);
    expect(t.reconnect).toEqual({ attempt: 2, at: 100 + 5000, offline: false });
    a.reconnectNow(t);
    await settle();
    expect(attempts()).toBe(2);
  });

  it("İptal: deneme yapılmaz, durum temizlenir", async () => {
    const t = await connectedTab();
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    a.cancelReconnect(t);
    expect(t.reconnect).toBeNull();
    await vi.advanceTimersByTimeAsync(200_000);
    expect(attempts()).toBe(0);
    a.reconnectNow(t); // bekleme yok: etkisiz
  });

  it("sekme beklerken kapatılırsa deneme yapılmaz", async () => {
    const t = await connectedTab();
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    a.closeTab(t.id);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(attempts()).toBe(0);
  });

  it("deneme sürerken sekme kapatılırsa veya iptal edilirse gelen bağlantı kapatılır", async () => {
    for (const stop of ["close", "cancel"] as const) {
      const d = deferred<ConnectResult>();
      const t = await connectedTab(() => d.promise);
      a.handleSshClosed({ connId: "c1", reason: "EOF" });
      await vi.advanceTimersByTimeAsync(2000);
      if (stop === "close") a.closeTab(t.id);
      else a.cancelReconnect(t);
      d.resolve({ status: "connected", connId: `yeni-${stop}` });
      await settle();
      expect(a.io.of("ssh_disconnect")).toContainEqual({ connId: `yeni-${stop}` });
      expect(a.app.connections[`yeni-${stop}`]).toBeUndefined();
      a.closeTab(t.id);
    }
  });

  it("çevrimdışıyken ağ beklenir, online olayıyla hemen denenir", async () => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const t = await connectedTab();
    a.handleSshClosed({ connId: "c1", reason: "Network unreachable" });
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.reconnect).toEqual({ attempt: 1, at: null, offline: true });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(attempts()).toBe(0);
    // Şimdi dene: hâlâ çevrimdışı → beklemeye döner
    a.reconnectNow(t);
    await settle();
    expect(attempts()).toBe(0);
    expect(t.reconnect).toMatchObject({ offline: true });
    online.mockReturnValue(true);
    dispatchEvent(new Event("online"));
    await settle();
    expect(attempts()).toBe(1);
    expect(t.reconnect).toMatchObject({ attempt: 2, offline: false });
  });

  it("çevrimdışı beklerken iptal edilirse durur", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const t = await connectedTab();
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    await vi.advanceTimersByTimeAsync(2000);
    a.cancelReconnect(t);
    dispatchEvent(new Event("online"));
    await settle();
    expect(attempts()).toBe(0);
    expect(t.reconnect).toBeNull();
  });

  it("kullanıcı kapattıysa (reason null) veya ayar kapalıysa başlamaz", async () => {
    const t = await connectedTab();
    a.handleSshClosed({ connId: "c1", reason: null });
    expect(t.reconnect).toBeNull();
    a.closeTab(t.id);
    a.settings.autoReconnect = false;
    const t2 = await connectedTab();
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    expect(t2.reconnect).toBeNull();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(a.io.of("ssh_connect")).toHaveLength(2); // yalnızca iki ilk bağlantı
  });

  it("yalnızca SSH sekmeleri; aynı bağlantıyı kullanan SFTP sekmesi kendisi denemez", async () => {
    const t = await connectedTab();
    await a.openProfile(prof("p1"), "sftp");
    const sftp = tab();
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    expect(t.reconnect).not.toBeNull();
    expect(sftp.reconnect).toBeNull();
    await vi.advanceTimersByTimeAsync(2000);
    expect(attempts()).toBe(1);
  });

  it("zaten bağlanmakta olan sekme için başlamaz", async () => {
    const t = await connectedTab();
    t.connecting = true;
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    expect(t.reconnect).toBeNull();
  });
});
