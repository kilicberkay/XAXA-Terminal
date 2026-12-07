// app.svelte.ts: kasa, profiller, sekmeler, bölmeler, çoklu komut, oturum kaydı ve bağlantı yaşam döngüsü
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import type { ConnectResult, Profile } from "./api";
import { OSC7_HOOK } from "./shell";
import { LEGACY_SNIPPETS_KEY, type Snippet } from "./snippets";
import { deferred, disposeApp, loadApp, settle, type AppCtx } from "./test-utils";

let a: AppCtx;

const prof = (id: string, extra: Partial<Profile> = {}): Profile => ({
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
  ...extra,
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
const lastToast = () => a.toasts.at(-1);
/** connected dönen bir SSH sekmesi açar */
async function sshTab(p = prof("p1"), connId = "c1") {
  a.io.handlers.ssh_connect = () => ({ status: "connected", connId });
  await a.openProfile(p, "ssh");
  return tab();
}

describe("kasa", () => {
  it.each([
    [{ exists: false, unlocked: false, legacyProfiles: true }, "setup", true],
    [{ exists: true, unlocked: false, legacyProfiles: false }, "locked", false],
  ])("initVault %j → %s", async (status, mode, legacy) => {
    a.io.handlers.vault_status = () => status;
    await a.initVault();
    expect(a.app.vault).toBe(mode);
    expect(a.app.legacyProfiles).toBe(legacy);
    expect(a.io.of("profiles_list")).toEqual([]);
  });

  it("initVault: açık kasada profiller ve komutlar yüklenir", async () => {
    a.io.handlers.vault_status = () => ({ exists: true, unlocked: true, legacyProfiles: false });
    a.io.handlers.profiles_list = () => [prof("p1")];
    a.io.handlers.snippets_get = () => [{ id: "s", name: "n", command: "ls", execute: false }];
    await a.initVault();
    expect(a.app.vault).toBe("unlocked");
    expect(a.app.profiles.map((p) => p.id)).toEqual(["p1"]);
    expect(a.app.snippets).toHaveLength(1);
  });

  it("hatırla: açılışta anahtarlıkla açılır; anahtar geçersizse işaret kalkar ve kilit ekranı kalır", async () => {
    a.io.handlers.vault_remember = () => undefined;
    await a.setRemember(true);
    expect(a.io.of("vault_remember")).toEqual([{ enabled: true }]);
    expect(localStorage.getItem("xaxa.vaultRemembered")).toBe("1");

    a.io.handlers.vault_status = () => ({ exists: true, unlocked: false, legacyProfiles: false });
    a.io.handlers.vault_unlock_remembered = () => undefined;
    await a.initVault();
    expect(a.app.vault).toBe("unlocked");

    // Oturum içinde kilitlenince anahtarlıkla otomatik açılmaz: ana parola gerekir
    a.vaultLocked();
    expect(a.remember.lockedInSession).toBe(true);
    await a.initVault();
    expect(a.app.vault).toBe("locked");
    expect(a.io.of("vault_unlock_remembered")).toHaveLength(1);

    a.remember.lockedInSession = false; // yeni uygulama açılışı gibi
    a.io.handlers.vault_unlock_remembered = () => Promise.reject("err.vault.rememberStale");
    await a.initVault();
    expect(a.app.vault).toBe("locked");
    expect(a.remember.on).toBe(false);
    expect(localStorage.getItem("xaxa.vaultRemembered")).toBeNull();
    expect(a.io.of("vault_unlock_remembered")).toHaveLength(2);

    // İşaret yokken denenmez; anahtarlık geçici hata verirse işaret kalır
    await a.initVault();
    expect(a.io.of("vault_unlock_remembered")).toHaveLength(2);
    await a.setRemember(true);
    a.io.handlers.vault_unlock_remembered = () => Promise.reject("err.vault.keychain|{\"error\":\"dbus\"}");
    expect(await a.unlockRemembered()).toBe(false);
    expect(a.remember.on).toBe(true);
  });

  it("resetVault hatırlama işaretini kaldırır", async () => {
    a.io.handlers.vault_remember = () => undefined;
    a.io.handlers.vault_reset = () => undefined;
    await a.setRemember(true);
    await a.resetVault();
    expect(a.remember.on).toBe(false);
  });

  it("initVault: durum alınamazsa hata metni gösterilir, yeniden denemede temizlenir", async () => {
    a.io.handlers.vault_status = () => Promise.reject("IPC yok");
    await a.initVault();
    expect(a.app.vaultError).toBe("IPC yok");
    expect(a.app.vault).toBe("loading");
    a.io.handlers.vault_status = () => ({ exists: false, unlocked: false, legacyProfiles: false });
    await a.initVault();
    expect(a.app.vaultError).toBeNull();
  });

  it("lockVault: kilitler, profil ve komutları bellekten siler; açık sekmeler sürer", async () => {
    await a.vaultOpened();
    a.app.profiles = [prof("p1")];
    a.app.snippets = [{ id: "s", name: "n", command: "ls", execute: false }];
    a.openLocal(null);
    a.lockVault();
    await settle();
    expect(a.io.of("vault_lock")).toHaveLength(1);
    expect(a.app.vault).toBe("locked");
    expect(a.app.profiles).toEqual([]);
    expect(a.app.snippets).toEqual([]);
    expect(a.app.tabs).toHaveLength(1);
  });

  it("lockVault: hata bildirilir, kasa açık kalır; kilitliyken komut gönderilmez", async () => {
    await a.vaultOpened();
    a.io.handlers.vault_lock = () => Promise.reject("meşgul");
    a.lockVault();
    await settle();
    expect(a.app.vault).toBe("unlocked");
    expect(lastToast()).toMatchObject({ kind: "error", message: "Kasa kilitlenemedi: meşgul" });
    a.app.vault = "locked";
    a.lockVault();
    expect(a.io.of("vault_lock")).toHaveLength(1);
  });

  it("vaultLocked: profil düzenleyici, ayarlar ve bağlantı soruları kapanır; kilitliyken soru açılmaz", async () => {
    await a.vaultOpened();
    a.app.editor = { profile: prof("p1") };
    a.app.settingsOpen = true;
    a.io.handlers.ssh_connect = () => ({ status: "hostKeyUnknown", host: "h", port: 22, keyType: "ssh-ed25519", fingerprint: "SHA256:x" });
    const pending = a.connectSsh({ host: "h", port: 22, username: "u", auth: "password" } as never, "u@h");
    await settle();
    expect(a.prompt.current?.type).toBe("hostKeyUnknown");
    a.vaultLocked();
    expect(a.app.editor).toBeNull();
    expect(a.app.settingsOpen).toBe(false);
    expect(a.prompt.current).toBeNull();
    expect(await pending).toBeNull();
    // Kilitliyken gelen yeni soru hiç gösterilmez
    const again = a.connectSsh({ host: "h", port: 22, username: "u", auth: "password" } as never, "u@h");
    await settle();
    expect(a.prompt.current).toBeNull();
    expect(await again).toBeNull();
  });

  it("vaultLocked olayı yalnızca açık kasada işlenir", () => {
    a.app.vault = "setup";
    a.app.profiles = [prof("p1")];
    a.vaultLocked();
    expect(a.app.vault).toBe("setup");
    expect(a.app.profiles).toHaveLength(1);
  });

  it("kilit açılınca kilitlemeden önceki odak geri gelir", async () => {
    const input = document.createElement("input");
    document.body.append(input);
    await a.vaultOpened();
    input.focus();
    a.vaultLocked();
    input.blur();
    await a.vaultOpened();
    await settle();
    expect(document.activeElement).toBe(input);
    input.remove();
  });

  it("resetVault: her şeyi temizler ve kurulum ekranına döner", async () => {
    await a.vaultOpened();
    await sshTab();
    Object.assign(a.app, { settingsOpen: true, editor: { profile: null }, legacyProfiles: true, profiles: [prof("p1")] });
    await a.resetVault();
    expect(a.io.of("vault_reset")).toHaveLength(1);
    expect(a.app).toMatchObject({ vault: "setup", profiles: [], snippets: [], recent: [], settingsOpen: false, editor: null, legacyProfiles: false });
    expect(localStorage.getItem("xaxa.recent")).toBeNull();
    expect(a.app.tabs).toHaveLength(1); // açık oturumlar sürer
  });

  it("resetVault hatası fırlatılır, durum değişmez", async () => {
    await a.vaultOpened();
    a.app.profiles = [prof("p1")];
    a.io.handlers.vault_reset = () => Promise.reject("izin yok");
    await expect(a.resetVault()).rejects.toBe("izin yok");
    expect(a.app.vault).toBe("unlocked");
    expect(a.app.profiles).toHaveLength(1);
  });
});

describe("profiller, kabuklar, komutlar", () => {
  it("loadProfiles / loadShells hatası listeyi boşaltır ve bildirir", async () => {
    a.app.profiles = [prof("p1")];
    a.io.handlers.profiles_list = () => Promise.reject("kilitli");
    await a.loadProfiles();
    expect(a.app.profiles).toEqual([]);
    expect(lastToast()?.message).toBe("Oturumlar yüklenemedi: kilitli");

    a.io.handlers.local_shells = () => [{ id: "/bin/bash", name: "bash", path: "/bin/bash", args: [] }];
    await a.loadShells();
    expect(a.app.shells).toEqual([{ id: "/bin/bash", name: "bash", path: "/bin/bash", args: [] }]);
    a.io.handlers.local_shells = () => Promise.reject("yok");
    await a.loadShells();
    expect(a.app.shells).toEqual([]);
    expect(lastToast()?.message).toBe("Yerel kabuklar alınamadı: yok");
  });

  const s1 = { id: "1", name: "a", command: "ls", execute: false };
  const s2 = { id: "2", name: "b", command: "df", execute: true };

  it("eski localStorage komutları kasaya bir kez taşınır ve silinir", async () => {
    localStorage.setItem(LEGACY_SNIPPETS_KEY, JSON.stringify([{ ...s1, name: "eski" }, s2]));
    a.io.handlers.snippets_get = () => [s1];
    await a.loadSnippets();
    expect(a.io.of("snippets_set")).toEqual([{ snippets: [s1, s2] }]);
    expect(a.app.snippets).toEqual([s1, s2]);
    expect(localStorage.getItem(LEGACY_SNIPPETS_KEY)).toBeNull();
    await a.loadSnippets();
    expect(a.io.of("snippets_set")).toHaveLength(1);
  });

  it("taşıma kaydedilemezse eski kayıt korunur", async () => {
    localStorage.setItem(LEGACY_SNIPPETS_KEY, JSON.stringify([s2]));
    a.io.handlers.snippets_get = () => [s1];
    a.io.handlers.snippets_set = () => Promise.reject("disk");
    await a.loadSnippets();
    expect(a.app.snippets).toEqual([s1]);
    expect(localStorage.getItem(LEGACY_SNIPPETS_KEY)).not.toBeNull();
    expect(lastToast()?.message).toBe("Komutlar kaydedilemedi: disk");
  });

  it("komutlar okunamazsa liste boşalır, taşıma denenmez", async () => {
    localStorage.setItem(LEGACY_SNIPPETS_KEY, JSON.stringify([s2]));
    a.app.snippets = [s1];
    a.io.handlers.snippets_get = () => Promise.reject("kilitli");
    await a.loadSnippets();
    expect(a.app.snippets).toEqual([]);
    expect(a.io.of("snippets_set")).toEqual([]);
    expect(lastToast()?.message).toBe("Komutlar yüklenemedi: kilitli");
  });

  it("saveSnippets başarıda listeyi günceller, hatada korur", async () => {
    expect(await a.saveSnippets([s1])).toBe(true);
    expect(a.app.snippets).toEqual([s1]);
    a.io.handlers.snippets_set = () => Promise.reject("x");
    expect(await a.saveSnippets([s2])).toBe(false);
    expect(a.app.snippets).toEqual([s1]);
  });
});

describe("son kullanılanlar", () => {
  it.each([
    ['["a", 1, "b", null]', ["a", "b"]],
    ["{bozuk", []],
    ['{"a":1}', []],
    ["null", []],
  ])("kayıt %s → %j", async (raw, expected) => {
    localStorage.setItem("xaxa.recent", raw);
    a = await loadApp();
    expect(a.app.recent).toEqual(expected);
  });

  it("açılan profil başa alınır, tekrar etmez, en fazla 8; forgetRecent siler", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c" });
    for (let i = 1; i <= 9; i++) await a.openProfile(prof(`p${i}`), "ssh");
    await a.openProfile(prof("p5"), "ssh");
    const expected = ["p5", "p9", "p8", "p7", "p6", "p4", "p3", "p2"];
    expect(a.app.recent).toEqual(expected);
    expect(JSON.parse(localStorage.getItem("xaxa.recent")!)).toEqual(expected);
    a.forgetRecent("p9");
    expect(JSON.parse(localStorage.getItem("xaxa.recent")!)).toEqual(expected.filter((x) => x !== "p9"));
  });
});

describe("sekmeler", () => {
  it("openLocal: varsayılan ve seçilen kabuk; tek bölme, etkin sekme olur", () => {
    a.openLocal(null);
    expect(tab()).toMatchObject({ kind: "local", title: "Yerel terminal", shell: null, layout: { cols: 1, rows: 1 }, sidePanel: true, follow: true });
    expect(tab().panes).toHaveLength(1);
    expect(tab().focusedPane).toBe(tab().panes[0].id);
    a.openLocal({ id: "/bin/zsh", name: "zsh", path: "/bin/zsh", args: [] });
    expect(tab()).toMatchObject({ title: "zsh", shell: "/bin/zsh" });
    expect(a.app.activeId).toBe(tab().id);
    expect(a.app.order).toEqual(a.app.tabs.map((t) => t.id));
    expect(a.activeTab()).toBe(tab());
  });

  it("openLocal(null) ayardaki varsayılan kabuğu kullanır; kabuk artık yoksa arka uca bırakır", () => {
    const ubuntu = { id: "wsl:Ubuntu 24.04", name: "Ubuntu 24.04", path: "C:\\Windows\\System32\\wsl.exe", args: ["-d", "Ubuntu 24.04"] };
    a.app.shells = [{ id: "/bin/bash", name: "bash", path: "/bin/bash", args: [] }, ubuntu];
    a.settings.defaultShell = "wsl:Ubuntu 24.04";
    a.openLocal(null);
    expect(tab()).toMatchObject({ title: "Ubuntu 24.04", shell: "wsl:Ubuntu 24.04" });
    a.settings.defaultShell = "wsl:Silinmis";
    a.openLocal(null);
    expect(tab()).toMatchObject({ title: "Yerel terminal", shell: null });
    a.settings.defaultShell = "";
    a.app.shells = [];
  });

  it("openForwards tektir: ikinci çağrı mevcut sekmeyi etkinleştirir", () => {
    a.openForwards();
    const id = tab().id;
    expect(tab()).toMatchObject({ kind: "forwards", title: "Port yönlendirme", panes: [], focusedPane: "" });
    a.openLocal(null);
    a.openForwards();
    expect(a.app.tabs).toHaveLength(2);
    expect(a.app.activeId).toBe(id);
  });

  it("closeTab: etkin sekme kapanınca aynı konumdaki (yoksa sondaki) sekme etkinleşir", () => {
    for (let i = 0; i < 3; i++) a.openLocal(null);
    const [x, y, z] = a.app.order;
    a.app.activeId = y;
    a.closeTab(y);
    expect(a.app.activeId).toBe(z);
    a.closeTab(z);
    expect(a.app.activeId).toBe(x);
    a.closeTab("yok");
    expect(a.app.order).toEqual([x]);
    a.closeTab(x);
    expect(a.app.activeId).toBeNull();
    expect(a.app.tabs).toEqual([]);
  });

  it("closeTab: etkin olmayan sekme kapanınca etkin sekme değişmez", () => {
    a.openLocal(null);
    a.openLocal(null);
    const [x, y] = a.app.order;
    a.closeTab(x);
    expect(a.app.activeId).toBe(y);
  });

  it("cycleTab görünen sırada iki yönde döner; sekme yoksa etkisiz", () => {
    a.cycleTab(1);
    expect(a.app.activeId).toBeNull();
    for (let i = 0; i < 3; i++) a.openLocal(null);
    const [x, y, z] = a.app.order;
    a.cycleTab(1);
    expect(a.app.activeId).toBe(x);
    a.cycleTab(-1);
    expect(a.app.activeId).toBe(z);
    a.moveTab(2, 0); // z, x, y
    a.cycleTab(1);
    expect(a.app.activeId).toBe(x);
  });

  it("etkin sekme yokken geri yön son sekmeye gider", () => {
    for (let i = 0; i < 3; i++) a.openLocal(null);
    a.app.activeId = null;
    a.cycleTab(-1);
    expect(a.app.activeId).toBe(a.app.order[2]);
  });

  it("moveTab yalnızca görünen sırayı değiştirir", () => {
    for (let i = 0; i < 3; i++) a.openLocal(null);
    const ids = [...a.app.order];
    a.moveTab(0, 2);
    expect(a.app.order).toEqual([ids[1], ids[2], ids[0]]);
    expect(a.app.tabs.map((t) => t.id)).toEqual(ids);
  });

  it("tabStatus", async () => {
    a.openForwards();
    expect(a.tabStatus(tab())).toBeNull();
    a.openLocal(null);
    const local = tab();
    expect(a.tabStatus(local)).toBe("connected");
    a.splitPane(local);
    a.markExited(local.panes[0], 0);
    expect(a.tabStatus(local)).toBe("connected");
    a.markExited(local.panes[1], 1);
    expect(a.tabStatus(local)).toBe("closed");
    const ssh = await sshTab();
    expect(a.tabStatus(ssh)).toBe("connected");
    ssh.connecting = true;
    expect(a.tabStatus(ssh)).toBe("connecting");
    ssh.connecting = false;
    a.app.connections.c1.status = "closed";
    expect(a.tabStatus(ssh)).toBe("closed");
  });

  it("takip tercihi yeni sekmelere taşınır", () => {
    a.openLocal(null);
    a.toggleFollow(tab());
    expect(tab().follow).toBe(false);
    expect(localStorage.getItem("xaxa.follow")).toBe("0");
    a.openLocal(null);
    expect(tab().follow).toBe(false);
    a.toggleFollow(tab());
    expect(localStorage.getItem("xaxa.follow")).toBe("1");
  });

  it("küçük durum yardımcıları", async () => {
    a.openLocal(null);
    const t = tab();
    const p = t.panes[0];
    a.setPaneTerm(p, "t1");
    a.setJoined(p, false);
    a.setPaneCwd(p, "/srv");
    a.openSearch(p);
    a.toggleSidePanel(t);
    t.offerSave = true;
    a.dismissSaveOffer(t);
    expect(p).toMatchObject({ termId: "t1", joined: false, cwd: "/srv", searchSeq: 1 });
    expect(t).toMatchObject({ sidePanel: false, offerSave: false });

    // renameTab, focusAdjacentPane, bell, closeAllTabs
    a.renameTab(t.id, "  Üretim  ");
    expect(t.title).toBe("Üretim");
    a.renameTab(t.id, "   ");
    expect(t.title).toBe("Üretim");

    a.splitPane(t);
    const [p1, p2] = t.panes;
    expect(t.focusedPane).toBe(p2.id);
    a.focusAdjacentPane(t, 1);
    expect(t.focusedPane).toBe(p1.id);
    a.focusAdjacentPane(t, -1);
    expect(t.focusedPane).toBe(p2.id);

    a.openLocal(null);
    const t2 = tab();
    a.setTabBell(t, true);
    expect(t.bell).toBe(true);
    a.app.activeId = t.id;
    await settle();
    expect(t.bell).toBe(false);

    a.closeAllTabs();
    expect(a.app.tabs).toEqual([]);
    expect(t2.id).toBeTruthy();
  });
});

describe("bölmeler", () => {
  it("splitPane: yön, odak; sıra 4'te dolunca ızgaraya geçer; en fazla 9 bölme", () => {
    a.openLocal(null);
    const t = tab();
    a.splitPane(t, "col");
    expect(t.layout).toEqual({ cols: 1, rows: 2 });
    expect(t.focusedPane).toBe(t.panes[1].id);
    a.splitPane(t);
    a.splitPane(t);
    expect(t.panes).toHaveLength(4);
    expect(t.layout).toEqual({ cols: 1, rows: 4 });
    a.splitPane(t);
    expect(t.layout).toEqual({ cols: 3, rows: 2 });
    for (let i = 0; i < 4; i++) a.splitPane(t);
    expect(t.panes).toHaveLength(9);
    expect(t.layout).toEqual({ cols: 3, rows: 3 });
    a.splitPane(t);
    expect(t.panes).toHaveLength(9);
    expect(lastToast()?.message).toBe("En fazla 9 bölme açılabilir");
    expect(new Set(t.panes.map((p) => p.id)).size).toBe(9);
  });

  it("splitPane: yan yana düzende alt alta bölmek ana bölmeli ızgaraya geçer", () => {
    a.openLocal(null);
    const t = tab();
    a.splitPane(t, "row");
    expect(t.layout).toEqual({ cols: 2, rows: 1 });
    a.splitPane(t, "col");
    expect(t.layout).toEqual({ cols: 2, rows: 2, main: true });
    a.splitPane(t, "col");
    expect(t.layout).toEqual({ cols: 2, rows: 2 });
  });

  it("setLayout: eksik bölmeleri açar, odaklı bölmeyi seçilen hücreye taşır; küçük düzen gizler, büyük geri getirir", () => {
    a.openLocal(null);
    const t = tab();
    const first = t.panes[0].id;
    t.sizes = { cols: [0.7, 0.3], rows: [1] };
    a.setLayout(t, { cols: 2, rows: 2, main: true }, 2);
    expect(t.panes).toHaveLength(3);
    expect(t.panes[2].id).toBe(first);
    expect(t.focusedPane).toBe(first);
    expect(t.sizes).toBeNull();
    a.setLayout(t, { cols: 3, rows: 3 });
    expect(t.panes).toHaveLength(9);
    expect(t.panes[2].id).toBe(first); // hücre verilmezse yer değişmez
    const order = t.panes.map((p) => p.id);
    t.focusedPane = order[7];
    a.setLayout(t, { cols: 1, rows: 1 });
    expect(t.layout).toEqual({ cols: 1, rows: 1 });
    expect(t.panes).toHaveLength(9); // hiçbiri kapanmadı
    expect(t.panes[0].id).toBe(order[7]); // odaklı bölme görünür kaldı
    expect(a.hiddenPanes(t)).toHaveLength(8);
    expect(a.visibleCount(t)).toBe(1);
    a.setLayout(t, { cols: 3, rows: 3 });
    expect(t.panes).toHaveLength(9); // gizliler geri geldi, yeni kabuk açılmadı
    expect(a.hiddenPanes(t)).toEqual([]);
  });

  it("showPane: gizli bölme odaklı hücreye gelir, odaklı olan gizlenir", () => {
    a.openLocal(null);
    const t = tab();
    a.setLayout(t, { cols: 2, rows: 2 });
    a.setLayout(t, { cols: 2, rows: 1 });
    const [p1, p2, p3, p4] = t.panes;
    t.focusedPane = p2.id;
    a.showPane(t, p4);
    expect(t.panes.map((p) => p.id)).toEqual([p1.id, p4.id, p3.id, p2.id]);
    expect(t.focusedPane).toBe(p4.id);
    a.showPane(t, p1); // zaten görünür: yalnızca odaklanır
    expect(t.focusedPane).toBe(p1.id);
    expect(t.panes[0]).toBe(p1);
  });

  it("closeHiddenPanes: onay ister; iptalde dokunmaz, onayda yalnızca gizlileri kapatır", async () => {
    a.openLocal(null);
    const t = tab();
    a.setLayout(t, { cols: 2, rows: 2 });
    a.setLayout(t, { cols: 2, rows: 1 });
    const visible = t.panes.slice(0, 2).map((p) => p.id);
    let run = a.closeHiddenPanes(t);
    expect(a.prompt.current).toMatchObject({ type: "confirm", body: "Gizli terminal sayısı: 2. İçlerinde çalışan komutlar sonlanır." });
    a.answer(a.prompt.current!, false);
    await run;
    expect(t.panes).toHaveLength(4);
    run = a.closeHiddenPanes(t);
    a.answer(a.prompt.current!, true);
    await run;
    expect(t.panes.map((p) => p.id)).toEqual(visible);
    expect(t.layout).toEqual({ cols: 2, rows: 1 });
    await a.closeHiddenPanes(t); // gizli yoksa sormaz
    expect(a.prompt.current).toBeNull();
  });

  it("gizli bölme varken: kapatılan görünür bölmenin yerine sıradaki gelir; yeni bölme gizlilerin önüne yerleşir", () => {
    a.openLocal(null);
    const t = tab();
    a.setLayout(t, { cols: 2, rows: 2 });
    a.setLayout(t, { cols: 1, rows: 1 });
    const [p1, p2] = t.panes;
    a.closePane(t, p1.id);
    expect(t.layout).toEqual({ cols: 1, rows: 1 });
    expect(t.panes[0]).toBe(p2);
    expect(t.focusedPane).toBe(p2.id);
    a.splitPane(t, "row");
    expect(t.layout).toEqual({ cols: 2, rows: 1 });
    expect(t.panes).toHaveLength(4);
    expect(t.panes[1].id).toBe(t.focusedPane); // yeni bölme görünür hücrede
  });

  it("focusAdjacentPane gizli bölmelere geçmez", () => {
    a.openLocal(null);
    const t = tab();
    a.setLayout(t, { cols: 2, rows: 2 });
    a.setLayout(t, { cols: 2, rows: 1 });
    const [p1, p2] = t.panes;
    t.focusedPane = p2.id;
    a.focusAdjacentPane(t, 1);
    expect(t.focusedPane).toBe(p1.id);
  });

  it("setLayout: kopuk SSH'de yeni bölme açılmaz", async () => {
    const ssh = await sshTab();
    a.app.connections.c1.status = "closed";
    a.setLayout(ssh, { cols: 2, rows: 2 });
    expect(ssh.panes).toHaveLength(1);
    expect(ssh.layout).toEqual({ cols: 1, rows: 1 });
  });

  it("closePane: boş kalan satır ve sütunlar atılır; ızgarada tek boş hücre kalabilir", () => {
    a.openLocal(null);
    const t = tab();
    a.setLayout(t, { cols: 3, rows: 3 });
    for (let i = 0; i < 3; i++) a.closePane(t, t.panes[8 - i].id);
    expect(t.layout).toEqual({ cols: 3, rows: 2 });
    a.closePane(t, t.panes[0].id);
    expect(t.layout).toEqual({ cols: 3, rows: 2 }); // 5 bölme, bir boş hücre
    a.closePane(t, t.panes[0].id);
    a.closePane(t, t.panes[0].id);
    expect(t.layout).toEqual({ cols: 3, rows: 1 });
    a.closePane(t, t.panes[0].id);
    expect(t.layout).toEqual({ cols: 2, rows: 1 });
    a.closePane(t, t.panes[0].id);
    expect(t.layout).toEqual({ cols: 1, rows: 1 });

    a.setLayout(t, { cols: 2, rows: 3, main: true });
    a.closePane(t, t.panes[3].id);
    expect(t.layout).toEqual({ cols: 2, rows: 2, main: true });
    a.closePane(t, t.panes[2].id);
    expect(t.layout).toEqual({ cols: 2, rows: 1 });
  });

  it("focusAdjacentPane: ızgarada dikey geçiş bir satır atlar", () => {
    a.openLocal(null);
    const t = tab();
    a.setLayout(t, { cols: 2, rows: 2 });
    const ids = t.panes.map((p) => p.id);
    t.focusedPane = ids[0];
    a.focusAdjacentPane(t, 1, true);
    expect(t.focusedPane).toBe(ids[2]);
    a.focusAdjacentPane(t, 1);
    expect(t.focusedPane).toBe(ids[3]);
    a.focusAdjacentPane(t, 1, true);
    expect(t.focusedPane).toBe(ids[1]);
  });

  it("splitPane: SFTP/forwards etkisiz; kopuk SSH bölünemez", async () => {
    a.openForwards();
    a.splitPane(tab());
    expect(tab().panes).toEqual([]);
    const ssh = await sshTab();
    a.app.connections.c1.status = "closed";
    a.splitPane(ssh);
    expect(ssh.panes).toHaveLength(1);
    expect(lastToast()?.message).toBe("Bölmek için bağlantı açık olmalı");
    a.app.connections.c1.status = "connected";
    a.splitPane(ssh);
    expect(ssh.panes).toHaveLength(2);
  });

  it("closePane: odaktaki kapanırsa ilk bölme odaklanır; son bölme sekmeyi kapatır", () => {
    a.openLocal(null);
    const t = tab();
    a.splitPane(t);
    a.splitPane(t);
    const [p1, p2, p3] = t.panes.map((p) => p.id);
    a.closePane(t, p2);
    expect(t.focusedPane).toBe(p3);
    a.closePane(t, p3);
    expect(t.focusedPane).toBe(p1);
    a.closePane(t, p1);
    expect(a.app.tabs).toEqual([]);
  });

  it("requestClosePane: ayar açıksa yalnızca canlı bölmede sorar; son bölmede sekme onayıyla kapanır; kapatmalar odak ister", async () => {
    a.openLocal(null);
    const t = tab();
    a.splitPane(t);
    a.splitPane(t);
    const [p1, p2, p3] = t.panes;
    a.setPaneTerm(p1, "t1");
    a.setPaneTerm(p2, "t2");
    a.markExited(p2, 0);
    let answer = false;
    a.io.handlers["plugin:dialog|message"] = () => (answer ? "Yes" : "No");
    const seq = a.app.focusSeq;

    // Ayar kapalı: sorulmaz
    a.settings.confirmCloseTab = false;
    await a.requestClosePane(t, p3.id);
    expect(t.panes).toHaveLength(2);
    expect(a.app.focusSeq).toBe(seq + 1);

    a.settings.confirmCloseTab = true;
    await a.requestClosePane(t, p2.id); // sonlanmış: sormadan kapanır
    expect(a.io.of("plugin:dialog|message")).toHaveLength(0);
    expect(t.panes.map((p) => p.id)).toEqual([p1.id]);

    a.splitPane(t);
    await a.requestClosePane(t, p1.id); // canlı: sorar, reddedilince kalır
    expect(a.io.of("plugin:dialog|message")).toHaveLength(1);
    expect(t.panes).toHaveLength(2);
    answer = true;
    await a.requestClosePane(t, p1.id);
    expect(t.panes).toHaveLength(1);

    a.setPaneTerm(t.panes[0], "t9");
    await a.requestClosePane(t, t.panes[0].id); // son bölme: sekme onayı
    expect(a.io.of("plugin:dialog|message")).toHaveLength(3);
    expect(a.app.tabs).toEqual([]);
    a.settings.confirmCloseTab = false;
  });

  it("restartPane: yerel bölme yeniden kurulur", () => {
    a.openLocal(null);
    const p = tab().panes[0];
    Object.assign(p, { termId: "t1", logging: true, cwd: "/x" });
    a.markExited(p, 130);
    expect(p).toMatchObject({ termId: null, exited: true, exitCode: 130 });
    a.restartPane(tab(), p);
    expect(p).toMatchObject({ key: 1, termId: null, exited: false, exitCode: null, cwd: null, logging: false });
  });

  it("restartPane: bağlı SSH bölmesi yeniden kurulur, kopuksa önce yeniden bağlanır", async () => {
    const t = await sshTab();
    const p = t.panes[0];
    const key = p.key;
    a.restartPane(t, p);
    expect(p.key).toBe(key + 1);
    expect(a.io.of("ssh_connect")).toHaveLength(1);
    a.handleSshClosed({ connId: "c1", reason: null });
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    a.restartPane(t, p);
    await settle();
    expect(a.io.of("ssh_connect")).toHaveLength(2);
    expect(t.connId).toBe("c2");
    expect(p.key).toBe(key + 2);
  });
});

describe("bölme kaynakları", () => {
  const debian = { id: "wsl:Debian", name: "Debian", path: "wsl.exe", args: ["-d", "Debian"] };

  it("yerel sekmede başka kabuk: bölmenin kendi kaynağı olur, bağlantı yok", () => {
    a.openLocal(null);
    const t = tab();
    a.launchInNewPane(t, { kind: "local", shell: debian });
    expect(t.panes).toHaveLength(2);
    expect(t.panes[1].source).toEqual({ kind: "local", shell: "wsl:Debian", title: "Debian" });
    expect(t.focusedPane).toBe(t.panes[1].id);
    expect(a.paneConnId(t, t.panes[1])).toBeNull();
  });

  it("yerel sekmede SSH bölmesi: bağlanır, bölme kapanınca bağlantı bırakılır", async () => {
    a.app.profiles = [prof("p1")];
    a.openLocal(null);
    const t = tab();
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c9" });
    const done = a.launchInNewPane(t, { kind: "ssh", profile: prof("p1") });
    expect(t.panes[1].connecting).toBe(true);
    await done;
    const p = t.panes[1];
    expect(p).toMatchObject({ connecting: false, source: { kind: "ssh", connId: "c9", profileId: "p1", title: "Sunucu p1" } });
    expect(a.paneConnId(t, p)).toBe("c9");
    expect(a.app.connections.c9).toMatchObject({ profileId: "p1", status: "connected" });
    a.closePane(t, p.id);
    await settle();
    expect(a.io.of("ssh_disconnect")).toEqual([{ connId: "c9" }]);
  });

  it("aynı profil açıksa yeniden bağlanmaz; bağlantı son kullanıcıyla kapanır", async () => {
    const t = await sshTab();
    await a.launchInNewPane(t, { kind: "ssh", profile: prof("p1") });
    expect(a.io.of("ssh_connect")).toHaveLength(1);
    expect(t.panes[1].source).toMatchObject({ kind: "ssh", connId: "c1" });
    a.closePane(t, t.panes[0].id);
    await settle();
    expect(a.io.of("ssh_disconnect")).toEqual([]);
    a.closeTab(t.id);
    await settle();
    expect(a.io.of("ssh_disconnect")).toEqual([{ connId: "c1" }]);
  });

  it("bağlantı kurulamazsa yeni bölme kapanır, hata bildirilir", async () => {
    a.openLocal(null);
    const t = tab();
    a.io.handlers.ssh_connect = () => {
      throw "reddedildi";
    };
    await a.launchInNewPane(t, { kind: "ssh", profile: prof("p1") });
    expect(t.panes).toHaveLength(1);
    expect(lastToast()?.kind).toBe("error");
  });

  it("bölmede başka kaynak: kabuk yeniden açılır, eski bağlantı bırakılır", async () => {
    a.openLocal(null);
    const t = tab();
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c9" });
    await a.launchInNewPane(t, { kind: "ssh", profile: prof("p1") });
    const p = t.panes[1];
    const key = p.key;
    await a.openInPane(t, p, { kind: "local", shell: debian });
    await settle();
    expect(p.key).toBe(key + 1);
    expect(p.source).toMatchObject({ kind: "local", shell: "wsl:Debian" });
    expect(a.io.of("ssh_disconnect")).toEqual([{ connId: "c9" }]);
  });

  it("restartPane: kopmuş SSH kaynağında profille yeniden bağlanır", async () => {
    a.app.profiles = [prof("p1")];
    a.openLocal(null);
    const t = tab();
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c9" });
    await a.launchInNewPane(t, { kind: "ssh", profile: prof("p1") });
    a.app.connections.c9.status = "closed";
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c10" });
    a.restartPane(t, t.panes[1]);
    await settle();
    expect(t.panes[1].source).toMatchObject({ kind: "ssh", connId: "c10" });
  });
});

describe("bölme boyutu ve büyütme", () => {
  it("resizePanes komşu sütunları değiştirir, toplam korunur ve en az %10 kalır", () => {
    a.openLocal(null);
    a.splitPane(tab());
    a.splitPane(tab());
    a.resizePanes(tab(), "cols", 0, 0.1);
    const s = tab().sizes!.cols;
    expect(s[0]).toBeCloseTo(1 / 3 + 0.1);
    expect(s[1]).toBeCloseTo(1 / 3 - 0.1);
    expect(s[2]).toBeCloseTo(1 / 3);
    expect(tab().sizes!.rows).toEqual([1]);
    a.resizePanes(tab(), "cols", 0, 5);
    expect(tab().sizes!.cols[1]).toBeCloseTo(0.1);
    a.resizePanes(tab(), "cols", 2, 0.1); // son sütunun sağında çizgi yok
    expect(tab().sizes!.cols[1]).toBeCloseTo(0.1);
    a.resizePanes(tab(), "rows", 0, 0.1); // tek satırda çizgi yok
    expect(tab().sizes!.rows).toEqual([1]);
  });

  it("resizePanes ızgarada satırları sütunlardan bağımsız değiştirir", () => {
    a.openLocal(null);
    a.setLayout(tab(), { cols: 2, rows: 2 });
    a.resizePanes(tab(), "rows", 0, -0.2);
    expect(tab().sizes!.rows[0]).toBeCloseTo(0.3);
    expect(tab().sizes!.cols).toEqual([0.5, 0.5]);
    a.resetPaneSizes(tab());
    expect(a.trackSizes(tab(), "rows")).toEqual([0.5, 0.5]);
  });

  it("toggleZoom odaklı bölmeyi büyütür; bölme kapanınca ve yeni bölmede büyütme kalkar", () => {
    a.openLocal(null);
    a.toggleZoom(tab()); // tek bölmede etkisiz
    expect(tab().zoomed ?? null).toBeNull();
    a.splitPane(tab());
    a.toggleZoom(tab());
    expect(tab().zoomed).toBe(tab().focusedPane);
    a.closePane(tab(), tab().focusedPane);
    expect(tab().zoomed).toBeNull();
    a.splitPane(tab());
    a.toggleZoom(tab());
    a.splitPane(tab());
    expect(tab().zoomed).toBeNull();
  });
});

describe("çoklu komut ve girdi", () => {
  function threePanes() {
    a.openLocal(null);
    a.splitPane(tab());
    a.openLocal(null);
    const [p1, p2, p3] = a.app.tabs.flatMap((t) => t.panes);
    a.setPaneTerm(p1, "t1");
    a.setPaneTerm(p2, "t2");
    a.setPaneTerm(p3, "t3");
    return [p1, p2, p3];
  }
  const writes = () => a.io.of("term_write").map((x) => [x.termId, x.data]);

  it("kapalıyken yalnızca o bölmeye yazar", async () => {
    const [p1] = threePanes();
    a.sendInput(p1, "ls\r");
    await settle();
    expect(writes()).toEqual([["t1", "ls\r"]]);
  });

  it("açılınca yalnızca etkin sekmenin bölmeleri katılır; arka plan sekmeleri güvende kalır", async () => {
    const [p1, p2, p3] = threePanes();
    // Tab 2 (p3) etkin, Tab 1 (p1, p2) arka planda
    a.setJoined(p3, false);
    a.setMultiExec(true);
    expect(p3.joined).toBe(true);
    expect(p1.joined).toBe(false);
    expect(p2.joined).toBe(false);
    expect(a.joinedCount()).toBe(1);

    // Kullanıcı arka plandaki p1'i elle katarsa ona da gider
    a.setJoined(p1, true);
    expect(a.joinedCount()).toBe(2);
    a.sendInput(p1, "x");
    a.sendInput(p2, "y");
    await settle();
    expect(writes()).toEqual([["t1", "x"], ["t3", "x"], ["t2", "y"]]);
  });

  it("terminali olmayan bölme atlanır ve sayılmaz; yazma hatası sessiz geçilir", async () => {
    const [p1, p2] = threePanes();
    // İlk sekmeyi etkinleştir (p1, p2 burada)
    a.app.activeId = a.app.tabs[0].id;
    a.markExited(p2, 0);
    a.setMultiExec(true);
    expect(a.joinedCount()).toBe(1);
    const before = a.toasts.length;
    a.io.handlers.term_write = () => Promise.reject("kapandı");
    a.sendInput(p1, "x");
    await settle();
    expect(writes()).toEqual([["t1", "x"]]);
    expect(a.toasts.length).toBe(before);
  });

  it("çoklu komut gizli bölmelere gitmez", async () => {
    a.openLocal(null);
    const t = tab();
    a.setLayout(t, { cols: 2, rows: 1 });
    a.setMultiExec(true);
    const [p1, p2] = t.panes;
    a.setPaneTerm(p1, "t1");
    a.setPaneTerm(p2, "t2");
    a.setLayout(t, { cols: 1, rows: 1 });
    expect(a.joinedCount()).toBe(1);
    a.sendInput(p1, "rm -rf build\r");
    await settle();
    expect(writes()).toEqual([["t1", "rm -rf build\r"]]);
  });

  it("setMultiExec(false) katılımı değiştirmez", () => {
    const [, , p3] = threePanes();
    a.setJoined(p3, false);
    a.setMultiExec(false);
    expect(p3.joined).toBe(false);
  });

  it("yakınlaştırma sırasında gizlenen bölmeye çoklu komut göndermez", async () => {
    a.openLocal(null);
    const t = tab();
    a.setLayout(t, { cols: 2, rows: 1 });
    const [p1, p2] = t.panes;
    a.setPaneTerm(p1, "t1");
    a.setPaneTerm(p2, "t2");
    a.setMultiExec(true);

    t.zoomed = p1.id;
    a.focusAdjacentPane(t, 1);
    expect(t.focusedPane).toBe(p1.id);
    a.sendInput(p1, "deneme");
    await settle();
    expect(writes()).toEqual([["t1", "deneme"]]);
    expect(a.joinedCount()).toBe(1);
  });

  it("runSnippet: {{değişken}} değerleri sorulur; iptalde hiçbir şey gönderilmez", async () => {
    threePanes();
    const run = a.runSnippet("systemctl restart {{svc}} && journalctl -u {{svc}}", true, "Yeniden başlat");
    const p = a.prompt.current!;
    expect(p).toMatchObject({ type: "vars", name: "Yeniden başlat", vars: ["svc"] });
    a.answer(p, { svc: "nginx" });
    await run;
    const cancelled = a.runSnippet("echo {{x}}", true);
    a.answer(a.prompt.current!, null);
    await cancelled;
    await settle();
    expect(writes()).toEqual([["t3", "systemctl restart nginx && journalctl -u nginx\r"]]);
  });

  it("runSnippet: terminal yoksa uyarır", () => {
    a.runSnippet("ls", true);
    expect(lastToast()?.message).toBe("Önce bir terminal açın");
    a.openLocal(null);
    a.runSnippet("ls", true);
    expect(a.io.of("term_write")).toEqual([]);
  });

  it("runSnippet: satır sonları CR olur, execute Enter ekler; odaktaki bölmeye gider", async () => {
    const [, , p3] = threePanes();
    a.runSnippet("a\nb\r\nc", true);
    a.runSnippet("d", false);
    await settle();
    expect(writes()).toEqual([["t3", "a\rb\rc\r"], ["t3", "d"]]);
    expect(a.focusedPane(tab())).toBe(p3);
  });

  it("runSnippet: çoklu komutta etkin sekmenin katılan tüm bölmelerine gider", async () => {
    threePanes();
    a.app.activeId = a.app.tabs[0].id;
    a.setMultiExec(true);
    a.runSnippet("uptime", true);
    await settle();
    expect(writes()).toEqual([["t1", "uptime\r"], ["t2", "uptime\r"]]);
  });

  it("runSnippet: odaktaki bölme gruptan çıkarıldıysa komut yalnızca ona gider (sendInput ile aynı kural)", async () => {
    const [, , p3] = threePanes();
    a.setMultiExec(true);
    a.setJoined(p3, false);
    a.runSnippet("rm -rf ./build", true);
    await settle();
    expect(writes()).toEqual([["t3", "rm -rf ./build\r"]]);
  });
});

describe("klasör eşitleme (OSC 7)", () => {
  it("enableCwdReport kancayı odaktaki terminale yazar; hata bildirilir", async () => {
    a.openLocal(null);
    a.enableCwdReport(tab());
    a.setPaneTerm(tab().panes[0], "t1");
    a.enableCwdReport(tab());
    await settle();
    expect(a.io.of("term_write")).toEqual([{ termId: "t1", data: OSC7_HOOK }]);
    a.io.handlers.term_write = () => Promise.reject("kapalı");
    a.enableCwdReport(tab());
    await settle();
    expect(lastToast()).toMatchObject({ kind: "error", message: "kapalı" });
  });

  it("cdFocusedPane: aynı klasörse yazmaz, güvensiz adı reddeder, yoksa güvenli cd gönderir", async () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.cdFocusedPane(tab(), "/srv");
    a.setPaneTerm(p, "t1");
    a.setPaneCwd(p, "/srv");
    a.cdFocusedPane(tab(), "/srv");
    a.cdFocusedPane(tab(), "/a\nrm -rf ~");
    expect(lastToast()).toMatchObject({ kind: "error", message: "Bu klasör adı terminale gönderilemez" });
    a.cdFocusedPane(tab(), "/it's here");
    await settle();
    expect(a.io.of("term_write")).toEqual([{ termId: "t1", data: " cd -- '/it'\\''s here'\r" }]);
    a.io.handlers.term_write = () => Promise.reject("kapalı");
    a.cdFocusedPane(tab(), "/b");
    await settle();
    expect(lastToast()?.message).toBe("kapalı");
  });
});

describe("oturum kaydı", () => {
  beforeEach(() => {
    vi.setSystemTime(new Date(2026, 0, 2, 3, 4, 5));
  });

  it("terminal yoksa uyarır", async () => {
    a.openLocal(null);
    await a.startSessionLog(tab(), tab().panes[0], false);
    expect(lastToast()?.message).toBe("Terminal açık değil");
  });

  it("dosya seçilince kayıt başlar; dosya adı güvenli ve zaman damgalı", async () => {
    a.openLocal({ id: "/bin/sh", name: 'root@h: "x"/y', path: "/bin/sh", args: [] });
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1");
    a.io.handlers["plugin:dialog|save"] = () => "/home/u/k.log";
    await a.startSessionLog(tab(), p, true);
    expect(a.io.of("plugin:dialog|save")).toEqual([
      {
        options: {
          title: "Oturumu kaydet",
          defaultPath: "root@h_x_y-20260102-030405.log",
          filters: [{ name: "Günlük dosyası", extensions: ["log", "txt"] }],
        },
      },
    ]);
    expect(a.io.of("session_log_start")).toEqual([{ termId: "t1", path: "/home/u/k.log", plain: true }]);
    expect(p.logging).toBe(true);
  });

  it("diyalog iptal edilirse veya bu sırada terminal değişirse başlamaz", async () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1");
    a.io.handlers["plugin:dialog|save"] = () => null;
    await a.startSessionLog(tab(), p, false);
    a.io.handlers["plugin:dialog|save"] = () => {
      a.setPaneTerm(p, "t2");
      return "/k.log";
    };
    await a.startSessionLog(tab(), p, false);
    expect(a.io.of("session_log_start")).toEqual([]);
    expect(p.logging).toBe(false);
  });

  it("başlatma hatası bildirilir", async () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1");
    a.io.handlers["plugin:dialog|save"] = () => "/k.log";
    a.io.handlers.session_log_start = () => Promise.reject("izin yok");
    await a.startSessionLog(tab(), p, false);
    expect(p.logging).toBe(false);
    expect(lastToast()).toMatchObject({ kind: "error", message: "Kayıt başlatılamadı: izin yok" });
  });

  it("kayıt başlatılırken terminal değişirse eski kaydı durdurur", async () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1");
    a.io.handlers["plugin:dialog|save"] = () => "/k.log";
    const pending = deferred<void>();
    a.io.handlers.session_log_start = () => pending.promise;
    const starting = a.startSessionLog(tab(), p, false);
    await settle();
    expect(a.io.of("session_log_start")).toHaveLength(1);

    a.setPaneTerm(p, "t2");
    pending.resolve();
    await starting;

    expect(p.logging).toBe(false);
    expect(a.io.of("session_log_stop")).toEqual([{ termId: "t1" }]);
  });

  it("stopSessionLog yalnızca kayıttayken durdurur; hata bildirilir", async () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1");
    a.stopSessionLog(p);
    p.logging = true;
    a.io.handlers.session_log_stop = () => Promise.reject("yok");
    a.stopSessionLog(p);
    await settle();
    expect(a.io.of("session_log_stop")).toEqual([{ termId: "t1" }]);
    expect(p.logging).toBe(false);
    expect(lastToast()?.message).toBe("yok");
  });

  it("sessionLogFailed kaydı bırakır ve bildirir", () => {
    a.openLocal(null);
    const p = tab().panes[0];
    p.logging = true;
    a.sessionLogFailed(p, "Disk dolu");
    expect(p.logging).toBe(false);
    expect(lastToast()).toMatchObject({ kind: "error", message: "Disk dolu" });
  });
});

describe("term-exit", () => {
  it("bölme sonlanır; kayıt önce (termId silinmeden) durdurulur", async () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1");
    p.logging = true;
    a.handleTermExit({ termId: "t1", code: 2 });
    await settle();
    expect(a.io.of("session_log_stop")).toEqual([{ termId: "t1" }]);
    expect(p).toMatchObject({ termId: null, exited: true, exitCode: 2, logging: false });
  });

  it("bilinmeyen terminal yok sayılır", () => {
    a.openLocal(null);
    a.setPaneTerm(tab().panes[0], "t1");
    a.handleTermExit({ termId: "t9", code: null });
    expect(tab().panes[0].exited).toBe(false);
  });
});

describe("hızlı bağlantı", () => {
  it.each([
    ["root@example.com", "root", "example.com", 22],
    ["  admin@192.0.2.1:2222 ", "admin", "192.0.2.1", 2222],
    ["u@[::1]:2200", "u", "::1", 2200],
    ["u@[fe80::1]", "u", "fe80::1", 22],
    ["u@h:65535", "u", "h", 65535],
    ["u@h:1", "u", "h", 1],
    ["ssh user@host -p 2222", "user", "host", 2222],
    ["ssh -p 2222 user@host", "user", "host", 2222],
    ["ssh -p2222 user@host", "user", "host", 2222],
    ["ssh user@host", "user", "host", 22],
    ["ssh user@[::1] -p 2200", "user", "::1", 2200],
    ["ssh -l user -p 2222 host", "user", "host", 2222],
    ["ssh -luser host:2200", "user", "host", 2200],
  ])("%s", async (text, username, host, port) => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    expect(a.quickConnect(text)).toBe(true);
    expect(tab()).toMatchObject({ kind: "ssh", title: `${username}@${host}`, offerSave: true, connecting: true });
    expect(tab().req).toEqual({
      host,
      port,
      username,
      auth: "agent",
      keyPath: null,
      profileId: null,
      secret: null,
      saveSecret: false,
      jumpProfileId: null,
      jumpSecret: null,
    });
    await settle();
    expect(tab()).toMatchObject({ connecting: false, connId: "c1" });
    expect(a.app.recent).toEqual([]); // kayıtlı profil değil
  });

  it.each([
    "",
    "u@",
    "@h",
    "u@h:0",
    "u@h:65536",
    "u@h:123456",
    "u @h",
    "u@h:abc",
    "u@h@x",
    "u@::1",
    "u@[::1",
    "ssh",
    "ssh user@host -p 0",
    "ssh user@host -p abc",
    "ssh -p 2222",
    "ssh -l a b@h",
    "ssh -x u@h",
    "ssh u@h -i",
    "ssh a@h b@h",
  ])(
    "geçersiz: %j",
    (text) => {
      expect(a.quickConnect(text)).toBe(false);
      expect(a.app.tabs).toEqual([]);
    },
  );

  it("-i ile anahtar dosyası kullanılır", () => {
    a.io.handlers.ssh_connect = () => new Promise(() => {});
    expect(a.quickConnect("ssh -i ~/.ssh/id_ed25519 -p 2200 root@h")).toBe(true);
    expect(tab().req).toMatchObject({ host: "h", port: 2200, username: "root", auth: "key", keyPath: "~/.ssh/id_ed25519" });
  });

  it("agent reddedince parola sorulur; sekme isteği parolaya geçer", async () => {
    const results: ConnectResult[] = [
      { status: "authFailed", message: "err.ssh.agentConnect", hop: "target" },
      { status: "connected", connId: "c1" },
    ];
    a.io.handlers.ssh_connect = () => results.shift();
    a.quickConnect("root@h");
    await settle();
    expect(a.prompt.current).toMatchObject({ type: "secret", kind: "password", hop: "target", error: null });
    a.answer(a.prompt.current!, { secret: "pw", save: false });
    await settle();
    expect(a.io.of("ssh_connect").map((x) => x.req as { auth: string; secret: string | null }).map((r) => [r.auth, r.secret])).toEqual([
      ["agent", null],
      ["password", "pw"],
    ]);
    expect(tab()).toMatchObject({ connId: "c1", req: { auth: "password", secret: null } });
  });

  it("kayıtlı profilin agent reddi parolaya düşmez", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "authFailed", message: "err.ssh.keyRejected", hop: "target" });
    await a.openProfile(prof("p1", { auth: "agent" }), "ssh");
    expect(a.prompt.current).toBeNull();
    expect(a.io.of("ssh_connect")).toHaveLength(1);
  });

  it("girdi kayıtlı profil adıysa profil açılır", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    a.app.profiles = [prof("p1", { name: "web 1", host: "w" })];
    expect(a.quickConnect(" web 1 ")).toBe(true);
    await settle();
    expect(tab()).toMatchObject({ title: "web 1", req: { profileId: "p1" } });
  });

  it("kullanıcı adı yoksa aynı sunucunun profili açılır, yoksa taslak düzenleyici", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    a.app.profiles = [prof("p1", { host: "Web.example", port: 22 })];
    expect(a.quickConnect("web.example")).toBe(true);
    await settle();
    expect(tab().req).toMatchObject({ profileId: "p1" });
    expect(a.app.editor).toBeNull();

    const n = a.app.tabs.length;
    expect(a.quickConnect("web.example:2222")).toBe(true);
    expect(a.app.tabs).toHaveLength(n);
    expect(a.app.editor).toEqual({ profile: null, draft: { name: "web.example", host: "web.example", port: 2222 } });
  });

  it("saveTabAsProfile: taslak doldurulur; kaydedilince sekme ve bağlantı profile bağlanır", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    a.quickConnect("root@h:2222");
    await settle();
    const t = tab();
    a.saveTabAsProfile(t);
    expect(a.app.editor).toMatchObject({
      profile: null,
      draft: { name: "root@h", host: "h", port: 2222, username: "root", auth: "agent", keyPath: null },
    });
    const p = prof("p7", { name: "Yeni", host: "h", port: 2222 });
    a.app.editor!.onSaved!(p);
    expect(t).toMatchObject({ offerSave: false, title: "Yeni" });
    expect(t.req).toMatchObject({ profileId: "p7", host: "h", port: 2222, secret: null });
    expect(a.app.connections.c1).toMatchObject({ profileId: "p7", label: "Yeni" });
    expect(a.app.recent).toEqual(["p7"]);
  });

  it("saveTabAsProfile: sekme kapanınca diyalog da kapanır; başka sekmenin kapanması etkilemez", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    a.quickConnect("root@h:2222");
    await settle();
    const t = tab();
    a.openLocal(null);
    const other = a.app.tabs.find((x) => x.id !== t.id)!;
    a.saveTabAsProfile(t);
    a.closeTab(other.id);
    expect(a.app.editor).not.toBeNull();
    a.closeTab(t.id);
    expect(a.app.editor).toBeNull();
  });

  it("saveTabAsProfile: isteği olmayan sekmede etkisiz", () => {
    a.openLocal(null);
    a.saveTabAsProfile(tab());
    expect(a.app.editor).toBeNull();
  });
});

describe("bağlantı yaşam döngüsü", () => {
  it("openProfile: profil isteği gizli bilgisiz oluşturulur, bağlantı kurulunca kaydedilir", async () => {
    const t = await sshTab(prof("p1", { auth: "key", keyPath: "/k", jumpProfileId: "j" }));
    expect(a.io.of("ssh_connect")[0].req).toEqual({
      host: "p1.example",
      port: 22,
      username: "root",
      auth: "key",
      keyPath: "/k",
      profileId: "p1",
      secret: null,
      saveSecret: false,
      jumpProfileId: "j",
      jumpSecret: null,
    });
    expect(t).toMatchObject({ title: "Sunucu p1", connId: "c1", connecting: false });
    expect(a.app.connections.c1).toEqual({ label: "Sunucu p1", profileId: "p1", status: "connected" });
    expect(a.liveConnections()).toEqual([{ connId: "c1", label: "Sunucu p1" }]);
  });

  it("SFTP aynı profilin açık bağlantısını kullanır; bağlantı son sekmeyle kapanır", async () => {
    const ssh = await sshTab();
    await a.openProfile(prof("p1"), "sftp");
    const sftp = tab();
    expect(sftp).toMatchObject({ kind: "sftp", title: "SFTP: Sunucu p1", connId: "c1", connecting: false, panes: [] });
    expect(a.io.of("ssh_connect")).toHaveLength(1);
    a.closeTab(ssh.id);
    expect(a.io.of("ssh_disconnect")).toEqual([]);
    expect(a.app.connections.c1).toBeDefined();
    a.closeTab(sftp.id);
    await settle();
    expect(a.io.of("ssh_disconnect")).toEqual([{ connId: "c1" }]);
    expect(a.app.connections).toEqual({});
  });

  it("SFTP: açık bağlantı yoksa (veya kopuksa) yeni bağlantı kurulur", async () => {
    await sshTab();
    a.app.connections.c1.status = "closed";
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    await a.openProfile(prof("p1"), "sftp");
    expect(tab().connId).toBe("c2");
  });

  it("kopmuş bağlantının sekmesi kapanınca ssh_disconnect gönderilmez; hata bildirilir", async () => {
    const t = await sshTab();
    a.app.connections.c1.status = "closed";
    a.closeTab(t.id);
    await settle();
    expect(a.io.of("ssh_disconnect")).toEqual([]);
    const t2 = await sshTab(prof("p2"), "c2");
    a.io.handlers.ssh_disconnect = () => Promise.reject("zaten yok");
    a.closeTab(t2.id);
    await settle();
    expect(lastToast()).toMatchObject({ kind: "error", message: "zaten yok" });
  });

  it("ilk bağlantı başarısızsa sekme kapanır", async () => {
    a.io.handlers.ssh_connect = () => Promise.reject("Bağlantı reddedildi");
    await a.openProfile(prof("p1"), "ssh");
    expect(a.app.tabs).toEqual([]);
    expect(lastToast()).toMatchObject({ kind: "error", message: "Sunucu p1: Bağlantı reddedildi" });
  });

  it("yeniden bağlanma başarısızsa sekme ve eski bağlantı kalır", async () => {
    const t = await sshTab();
    a.handleSshClosed({ connId: "c1", reason: null });
    a.io.handlers.ssh_connect = () => Promise.reject("zaman aşımı");
    await a.connectTab(t);
    expect(a.app.tabs).toHaveLength(1);
    expect(t.connId).toBe("c1");
    expect(a.tabStatus(t)).toBe("closed");
  });

  it("bağlanırken sekme kapatılırsa gelen bağlantı kapatılır", async () => {
    const d = deferred<unknown>();
    a.io.handlers.ssh_connect = () => d.promise;
    const done = a.openProfile(prof("p1"), "ssh");
    await settle();
    expect(a.tabStatus(tab())).toBe("connecting");
    a.closeTab(tab().id);
    d.resolve({ status: "connected", connId: "c9" });
    await done;
    await settle();
    expect(a.io.of("ssh_disconnect")).toEqual([{ connId: "c9" }]);
    expect(a.app.connections).toEqual({});
  });

  it("yeniden bağlanınca bölmeler yeniden kurulur, eski açık bağlantı bırakılır", async () => {
    const t = await sshTab();
    a.splitPane(t);
    t.panes.forEach((p, i) => a.setPaneTerm(p, `t${i}`));
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    await a.connectTab(t);
    await settle();
    expect(t.connId).toBe("c2");
    expect(t.panes.map((p) => [p.key, p.termId])).toEqual([[2, null], [1, null]]);
    expect(a.io.of("ssh_disconnect")).toEqual([{ connId: "c1" }]);
    expect(Object.keys(a.app.connections)).toEqual(["c2"]);
  });

  it("isteği olmayan sekmede connectTab etkisiz", async () => {
    a.openLocal(null);
    await a.connectTab(tab());
    expect(a.io.of("ssh_connect")).toEqual([]);
  });

  it("liveConnections yalnızca açık bağlantıları verir", async () => {
    await sshTab(prof("p1"), "c1");
    await sshTab(prof("p2"), "c2");
    a.handleSshClosed({ connId: "c1", reason: null });
    expect(a.liveConnections()).toEqual([{ connId: "c2", label: "Sunucu p2" }]);
  });
});

describe("kayıtlı tüneller", () => {
  it("SSH sekmesi bağlanınca profilin tünelleri başlatılır; SFTP sekmesinde başlatılmaz; hata bildirilir", async () => {
    const tunnels = [
      { kind: "local" as const, bindHost: "127.0.0.1", bindPort: 8080, destHost: "db", destPort: 5432 },
      { kind: "remote" as const, bindHost: "127.0.0.1", bindPort: 9000, destHost: "localhost", destPort: 3000 },
    ];
    const p = prof("p1", { tunnels });
    a.app.profiles = [p];
    a.io.handlers.forward_start = (x) => {
      if ((x.spec as { bindPort: number }).bindPort === 9000) throw "err.forward.inUse";
      return "f1";
    };
    await sshTab(p, "c1");
    await settle();
    expect(a.io.of("forward_start")).toEqual(tunnels.map((spec) => ({ connId: "c1", spec })));
    expect(lastToast()?.message).toContain("9000");

    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    const p2 = prof("p2", { tunnels });
    a.app.profiles = [p, p2];
    await a.openProfile(p2, "sftp");
    await settle();
    expect(a.io.of("forward_start")).toHaveLength(2);
  });
});

describe("başlangıç komutu", () => {
  it("bağlantı başına bir kez çalışır; bölme açmak tekrarlamaz; yeni bağlantıda yine çalışır", async () => {
    const p = prof("p1", { startupCommand: "tmux attach" });
    a.app.profiles = [p];
    const t = await sshTab(p, "c1");
    a.runStartupCommand(t, "s1");
    a.runStartupCommand(t, "s2"); // bölme
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    await a.connectTab(t);
    a.runStartupCommand(t, "s3");
    await settle();
    expect(a.io.of("term_write").map((x) => [x.termId, x.data])).toEqual([
      ["s1", "tmux attach\r"],
      ["s3", "tmux attach\r"],
    ]);
  });
});

describe("ssh-closed", () => {
  it("bağlantı kapalı işaretlenir, nedenli bildirim; tekrar gelen olay yok sayılır", async () => {
    a.settings.autoReconnect = false;
    await sshTab();
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    expect(a.app.connections.c1.status).toBe("closed");
    expect(lastToast()).toMatchObject({ kind: "error", message: "Sunucu p1: bağlantı koptu (EOF)" });
    const n = a.toasts.length;
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    a.handleSshClosed({ connId: "yok", reason: "EOF" });
    expect(a.toasts.length).toBe(n);
  });

  it("nedensiz (kullanıcı kapattı) bildirimde parantez yok", async () => {
    await sshTab();
    a.handleSshClosed({ connId: "c1", reason: null });
    expect(lastToast()?.message).toBe("Sunucu p1: bağlantı koptu");
    expect(tab().reconnect).toBeNull();
  });
});

describe("eşzamanlılık ve savunmacı korumalar", () => {
  it("connectTab sürerken ikinci çağrı yok sayılır; aktif autoReconnect iptal edilir", async () => {
    const t = await sshTab();
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    expect(t.reconnect).not.toBeNull();
    const d = deferred<unknown>();
    a.io.handlers.ssh_connect = () => d.promise;
    const first = a.connectTab(t);
    expect(t.reconnect).toBeNull();
    expect(t.connecting).toBe(true);
    const second = a.connectTab(t);
    await second;
    expect(a.io.of("ssh_connect")).toHaveLength(2); // ilk bağlantı + 1 yeniden bağlanma
    d.resolve({ status: "connected", connId: "c2" });
    await first;
    expect(t.connId).toBe("c2");
  });

  it("kasa yüklenirken kilitlenirse geç gelen profil/komut verisi belleğe yazılmaz", async () => {
    const dp = deferred<Profile[]>();
    const ds = deferred<Snippet[]>();
    a.io.handlers.profiles_list = () => dp.promise;
    a.io.handlers.snippets_get = () => ds.promise;
    const opening = a.vaultOpened();
    a.vaultLocked();
    dp.resolve([prof("p1")]);
    ds.resolve([{ id: "s1", name: "ls", command: "ls", execute: true }]);
    await opening;
    expect(a.app.vault).toBe("locked");
    expect(a.app.profiles).toEqual([]);
    expect(a.app.snippets).toEqual([]);
  });

  it("closeTab id order içinde yoksa son sekmeyi yanlışlıkla silmez", () => {
    a.openLocal(null);
    a.openLocal(null);
    const [t1, t2] = a.app.tabs;
    a.app.order.splice(a.app.order.indexOf(t1.id), 1);
    a.closeTab(t1.id);
    expect(a.app.order).toEqual([t2.id]);
    expect(a.app.tabs.map((t) => t.id)).toEqual([t2.id]);
  });
});

describe("denetim düzeltmeleri", () => {
  it("aynı profile eşzamanlı bağlanan iki bölmeden biri kapanırsa paylaşılan bağlantı kapatılmaz", async () => {
    a.openLocal(null);
    const t = tab();
    const d = deferred<ConnectResult>();
    a.io.handlers.ssh_connect = () => d.promise;
    const pA = a.splitPane(t)!;
    const pB = a.splitPane(t)!;
    const A = a.openInPane(t, pA, { kind: "ssh", profile: prof("p1") });
    const B = a.openInPane(t, pB, { kind: "ssh", profile: prof("p1") });
    a.closePane(t, pA.id);
    d.resolve({ status: "connected", connId: "c1" });
    expect(await A).toBe(false);
    expect(await B).toBe(true);
    await settle();
    expect(a.io.of("ssh_connect")).toHaveLength(1);
    expect(a.io.of("ssh_disconnect")).toEqual([]);
    expect(pB.source).toMatchObject({ kind: "ssh", connId: "c1" });
  });

  it("SSH sekmesi yeniden bağlanınca aynı bağlantıyı paylaşan SFTP sekmesi de yeni bağlantıya geçer", async () => {
    const t = await sshTab();
    await a.openProfile(prof("p1"), "sftp");
    const s = tab();
    expect(s.connId).toBe("c1");
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(t.connId).toBe("c2");
    expect(s.connId).toBe("c2");
    expect(a.app.connections.c1).toBeUndefined();
  });

  it("tek başına SFTP sekmesi kopunca kendisi yeniden bağlanır", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    await a.openProfile(prof("p1"), "sftp");
    const s = tab();
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    expect(s.reconnect).not.toBeNull();
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(s.connId).toBe("c2");
  });

  it("sekme yeniden bağlanırken kasa kilitliyse deneme hakkı harcanmaz", async () => {
    const t = await sshTab();
    a.io.handlers.ssh_connect = () => Promise.reject("ağ hatası");
    a.app.vault = "locked";
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(a.io.of("ssh_connect")).toHaveLength(1);
    expect(t.reconnect).toMatchObject({ attempt: 1 });
    a.app.vault = "unlocked";
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(t.connId).toBe("c2");
  });

  describe("bölme bağlantısının yeniden kurulması", () => {
    async function paneOnConn() {
      a.app.profiles = [prof("p1")];
      a.openLocal(null);
      const t = tab();
      a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c9" });
      await a.launchInNewPane(t, { kind: "ssh", profile: prof("p1") });
      a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c10" });
      return { t, p: t.panes[1] };
    }

    it("kasa kilitliyken beklenir (profiller boşalsa da vazgeçilmez); açılınca bağlanır", async () => {
      const { p } = await paneOnConn();
      a.handleSshClosed({ connId: "c9", reason: "EOF" });
      a.app.vault = "locked";
      a.app.profiles = [];
      await vi.advanceTimersByTimeAsync(120_000);
      expect(a.io.of("ssh_connect")).toHaveLength(1);
      a.app.vault = "unlocked";
      await vi.advanceTimersByTimeAsync(5000);
      await settle();
      expect(p.source).toMatchObject({ kind: "ssh", connId: "c10" });
    });

    it("restartPane bekleyen denemeyi hemen başlatır, ikinci bağlantı açmaz", async () => {
      const { t, p } = await paneOnConn();
      a.handleSshClosed({ connId: "c9", reason: "EOF" });
      a.restartPane(t, p);
      await settle();
      expect(a.io.of("ssh_connect")).toHaveLength(2);
      expect(p.source).toMatchObject({ kind: "ssh", connId: "c10" });
    });
  });

  it("bağlanırken sekme kapatılırsa açık parola diyaloğu iptal edilir", async () => {
    a.app.vault = "unlocked";
    a.io.handlers.ssh_connect = () => ({ status: "needSecret", kind: "password", hop: "target" });
    const done = a.openProfile(prof("p1"), "ssh");
    await settle();
    expect(a.prompt.current).toMatchObject({ type: "secret" });
    a.closeTab(tab().id);
    expect(a.prompt.current).toBeNull();
    await done;
    expect(a.io.of("ssh_connect")).toHaveLength(1);
  });

  it("localStorage yazılamazsa sekme açma ve izleme ayarı bozulmaz", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("dolu", "QuotaExceededError");
    });
    const t = await sshTab();
    expect(() => a.toggleFollow(t)).not.toThrow();
    expect(a.app.recent).toEqual(["p1"]);
  });

  it("moveTab sınır dışı dizinleri yok sayar", () => {
    a.openLocal(null);
    a.openLocal(null);
    const order = [...a.app.order];
    a.moveTab(5, 0);
    a.moveTab(0, 5);
    a.moveTab(-1, 0);
    expect(a.app.order).toEqual(order);
  });
});
