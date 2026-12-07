import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Profile, SshConfigHost } from "../lib/api";
import { app } from "../lib/app.svelte";
import { toasts } from "../lib/toast.svelte";
import SshConfigImport from "./SshConfigImport.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi, type Handler } from "./test-utils";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

const hosts: SshConfigHost[] = [
  { alias: "web", host: "web.example.com", port: 22, username: "deploy", keyPath: "~/.ssh/id_ed25519", proxyJump: null },
  { alias: "db", host: "10.0.0.5", port: 2222, username: null, keyPath: null, proxyJump: null },
  { alias: "old", host: "OLD.example.com", port: 22, username: "root", keyPath: null, proxyJump: null },
];
const existing: Profile = {
  id: "p1",
  name: "Eski",
  group: null,
  host: "old.example.com",
  port: 22,
  username: "root",
  auth: "agent",
  keyPath: null,
  jumpProfileId: null,
  hasSecret: false,
};

const dialog = () => document.querySelector('dialog[aria-label="~/.ssh/config içe aktar"]') as HTMLDialogElement;
const box = (alias: string) => screen.getByRole("checkbox", { name: `${alias} içe aktar` }) as HTMLInputElement;
const importBtn = () => within(dialog()).getByRole("button", { name: /(i|İ)çe aktar$/ }) as HTMLButtonElement;
const rowOf = (alias: string) => box(alias).closest("tr") as HTMLElement;
const toastList = () => toasts.map((t) => [t.kind, t.message]);

async function setup(handlers: Record<string, Handler> = {}) {
  const onImported = vi.fn();
  const m = mockApi({
    ssh_config_hosts: () => hosts,
    profiles_list: () => [existing],
    profile_save: (a) => ({ ...(a.profile as object), id: "new", hasSecret: false }),
    ...handlers,
  });
  const r = render(SshConfigImport, { open: true, onImported });
  await flush();
  return { m, onImported, ...r };
}

describe("SshConfigImport", () => {
  beforeEach(() => {
    app.profiles = [];
    toasts.length = 0;
    vi.mocked(openDialog).mockReset();
  });
  afterEach(() => {
    clearMocks();
  });

  it("kapalıyken hiçbir şey yüklenmez", async () => {
    const m = mockApi({ ssh_config_hosts: () => hosts, profiles_list: () => [] });
    render(SshConfigImport, { open: false, onImported: vi.fn() });
    await flush();
    expect(m.calls).toEqual([]);
  });

  it("yüklenirken bekleme metni gösterilir", async () => {
    let resolve!: (h: SshConfigHost[]) => void;
    mockApi({ ssh_config_hosts: () => new Promise((r) => (resolve = r)), profiles_list: () => [] });
    render(SshConfigImport, { open: true, onImported: vi.fn() });
    await flush();
    expect(within(dialog()).getByText("Yükleniyor…")).toBeTruthy();
    expect(importBtn().disabled).toBe(true);
    resolve(hosts);
    await flush();
    expect(within(dialog()).queryByText("Yükleniyor…")).toBeNull();
  });

  it("Host girdileri listelenir; mevcut profiller işaretlenir ve seçilmez", async () => {
    const { m } = await setup();
    expect(m.called("ssh_config_hosts")).toBe(true);
    expect(m.called("profiles_list")).toBe(true);

    expect(rowOf("web").textContent).toContain("deploy@web.example.com:22");
    expect(rowOf("web").textContent).toContain("~/.ssh/id_ed25519");
    expect(box("web").checked).toBe(true);

    expect(rowOf("db").textContent).toContain("@10.0.0.5:2222");
    expect(rowOf("db").textContent).toContain("agent");
    expect(screen.getByRole("textbox", { name: "db kullanıcı adı" })).toBeTruthy();
    expect(box("db").checked).toBe(true);

    // Ana makine adı büyük/küçük harf duyarsız karşılaştırılır
    expect(within(rowOf("old")).getByText("Zaten var")).toBeTruthy();
    expect(box("old").checked).toBe(false);
    expect(within(rowOf("web")).queryByText("Zaten var")).toBeNull();

    expect(importBtn().textContent?.trim()).toBe("2 oturumu içe aktar");
  });

  it("seçim sayısı düğmeye yansır; hiçbiri seçili değilse düğme devre dışıdır", async () => {
    await setup();
    await fireEvent.click(box("old"));
    expect(importBtn().textContent?.trim()).toBe("3 oturumu içe aktar");
    await fireEvent.click(box("old"));
    await fireEvent.click(box("web"));
    await fireEvent.click(box("db"));
    expect(importBtn().textContent?.trim()).toBe("İçe aktar");
    expect(importBtn().disabled).toBe(true);
  });

  it("seçilenler doğru profil verisiyle içe aktarılır; başarıda kapanır", async () => {
    const { m, onImported } = await setup();
    await fireEvent.input(screen.getByLabelText("Grup"), { target: { value: "  Sunucular " } });
    await fireEvent.input(screen.getByRole("textbox", { name: "db kullanıcı adı" }), { target: { value: " admin " } });
    await fireEvent.click(importBtn());
    await flush();

    expect(m.argsOf("profile_save")).toEqual([
      {
        profile: {
          id: "",
          name: "web",
          group: "Sunucular",
          protocol: "ssh",
          host: "web.example.com",
          port: 22,
          username: "deploy",
          auth: "key",
          keyPath: "~/.ssh/id_ed25519",
          jumpProfileId: null,
        },
      },
      {
        profile: {
          id: "",
          name: "db",
          group: "Sunucular",
          protocol: "ssh",
          host: "10.0.0.5",
          port: 2222,
          username: "admin",
          auth: "agent",
          keyPath: null,
          jumpProfileId: null,
        },
      },
    ]);
    expect(toastList()).toEqual([["success", "2 oturum içe aktarıldı"]]);
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(dialog().open).toBe(false);
  });

  it("varsayılan grup 'ssh config'; boş grup null gönderilir", async () => {
    const { m } = await setup();
    expect((screen.getByLabelText("Grup") as HTMLInputElement).value).toBe("ssh config");
    await fireEvent.click(box("db"));
    await fireEvent.input(screen.getByLabelText("Grup"), { target: { value: "   " } });
    await fireEvent.click(importBtn());
    await flush();
    expect(m.argsOf("profile_save").map((a) => (a.profile as Profile).group)).toEqual([null]);
  });

  it("kullanıcı adı eksik seçili girdi varsa hiçbir şey kaydedilmez ve hata gösterilir", async () => {
    const { m, onImported } = await setup();
    await fireEvent.click(importBtn());
    await flush();
    expect(m.called("profile_save")).toBe(false);
    const user = screen.getByRole("textbox", { name: "db kullanıcı adı" });
    expect(within(rowOf("db")).getByText("Kullanıcı adı gerekli")).toBeTruthy();
    expect(user.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(user.getAttribute("aria-describedby")!)?.textContent).toBe("Kullanıcı adı gerekli");
    expect(toastList()).toEqual([["error", "Kullanıcı adı gerekli: 1 oturum"]]);
    expect(onImported).not.toHaveBeenCalled();
    expect(dialog().open).toBe(true);

    // Seçimden çıkarılınca diğerleri aktarılabilir
    await fireEvent.click(box("db"));
    await fireEvent.click(importBtn());
    await flush();
    expect(m.argsOf("profile_save").map((a) => (a.profile as Profile).name)).toEqual(["web"]);
  });

  it("süzgeçle gizlenen satırda kullanıcı adı eksikse süzgeç temizlenir ve hata görünür", async () => {
    const { m } = await setup();
    const search = screen.getByRole("searchbox", { name: "Sunucuları filtrele" }) as HTMLInputElement;
    await fireEvent.input(search, { target: { value: "web" } });
    await fireEvent.click(importBtn());
    await flush();
    expect(m.called("profile_save")).toBe(false);
    expect(search.value).toBe("");
    expect(within(rowOf("db")).getByText("Kullanıcı adı gerekli")).toBeTruthy();
  });

  it("kaynak sekmeleri ok tuşlarıyla değişir; yalnız seçili sekme sekme sırasındadır", async () => {
    await setup();
    const tabs = within(dialog()).getAllByRole("tab");
    expect(tabs.map((x) => x.tabIndex)).toEqual([0, -1, -1, -1, -1]);
    tabs[0].focus();
    await fireEvent.keyDown(tabs[0], { key: "ArrowRight" });
    await flush();
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tabs[1]);
  });

  it("kısmi hata: başarılılar tekrar gönderilmez, hata satırda ve bildirimde gösterilir", async () => {
    let failDb = true;
    const { m, onImported } = await setup({
      profile_save: (a) => {
        const p = a.profile as Profile;
        if (p.name === "db" && failDb) throw "Kasa kilitli";
        return { ...p, id: "new", hasSecret: false };
      },
    });
    await fireEvent.input(screen.getByRole("textbox", { name: "db kullanıcı adı" }), { target: { value: "admin" } });
    await fireEvent.click(importBtn());
    await flush();

    expect(m.argsOf("profile_save")).toHaveLength(2);
    expect(toastList()).toEqual([["error", "1 oturum içe aktarıldı, 1 başarısız"]]);
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(dialog().open).toBe(true);
    expect(within(rowOf("db")).getByText("Kasa kilitli")).toBeTruthy();
    expect(box("web").checked).toBe(false);
    expect(within(rowOf("web")).getByText("Zaten var")).toBeTruthy();
    expect(box("db").checked).toBe(true);

    failDb = false;
    await fireEvent.click(importBtn());
    await flush();
    expect(m.argsOf("profile_save").map((a) => (a.profile as Profile).name)).toEqual(["web", "db", "db"]);
    expect(toastList().at(-1)).toEqual(["success", "1 oturum içe aktarıldı"]);
    expect(onImported).toHaveBeenCalledTimes(2);
    expect(dialog().open).toBe(false);
  });

  it("hepsi başarısızsa onImported çağrılmaz", async () => {
    const { onImported } = await setup({
      profile_save: () => {
        throw "hata";
      },
    });
    await fireEvent.click(box("db"));
    await fireEvent.click(importBtn());
    await flush();
    expect(toastList()).toEqual([["error", "0 oturum içe aktarıldı, 1 başarısız"]]);
    expect(onImported).not.toHaveBeenCalled();
    expect(dialog().open).toBe(true);
  });

  it("içe aktarma sürerken seçim kutuları ve düğme devre dışıdır", async () => {
    let resolve!: () => void;
    await setup({ profile_save: () => new Promise<void>((r) => (resolve = r)) });
    await fireEvent.click(box("db"));
    await fireEvent.click(importBtn());
    await flush();
    expect(importBtn().disabled).toBe(true);
    expect(box("web").disabled).toBe(true);
    resolve();
    await flush();
    expect(dialog().open).toBe(false);
  });

  it("Host girdisi yoksa boş durum gösterilir", async () => {
    await setup({ ssh_config_hosts: () => [] });
    expect(within(dialog()).getByText(/içe aktarılabilecek bir Host girdisi bulunamadı/)).toBeTruthy();
    expect(importBtn().disabled).toBe(true);
  });

  it("yükleme hatası gösterilir; Tekrar dene yeniden yükler", async () => {
    let fail = true;
    const { m } = await setup({
      ssh_config_hosts: () => {
        if (fail) throw "~/.ssh/config okunamadı";
        return hosts;
      },
    });
    const alert = within(dialog()).getByRole("alert");
    expect(alert.textContent).toContain("~/.ssh/config okunamadı");
    fail = false;
    await fireEvent.click(within(alert).getByRole("button", { name: "Tekrar dene" }));
    await flush();
    expect(within(dialog()).queryByRole("alert")).toBeNull();
    expect(m.argsOf("ssh_config_hosts")).toHaveLength(2);
    expect(box("web")).toBeTruthy();
  });

  it("Vazgeç kapatır; yeniden açılınca liste tazelenir", async () => {
    const { m, rerender, onImported } = await setup();
    await fireEvent.click(within(dialog()).getByRole("button", { name: "Vazgeç" }));
    expect(dialog().open).toBe(false);
    expect(m.called("profile_save")).toBe(false);
    expect(onImported).not.toHaveBeenCalled();
    await rerender({ open: true });
    await flush();
    expect(m.argsOf("ssh_config_hosts")).toHaveLength(2);
    expect(dialog().open).toBe(true);
  });

  it("tümünü seç / kaldır, arama filtresi, grup önerileri, varsayılan kullanıcı adı ve form gönderimi çalışır", async () => {
    app.profiles = [{ ...existing, group: "Prod" }, { ...existing, id: "p2", group: "Dev" }];
    const { m } = await setup();

    // Grup datalist önerileri
    const datalist = dialog().querySelector("datalist");
    expect([...datalist!.querySelectorAll("option")].map((o) => o.value)).toEqual(["Dev", "Prod"]);

    // Varsayılan kullanıcı adı eksik satıra uygulanır
    await fireEvent.input(screen.getByLabelText("Varsayılan kullanıcı adı"), { target: { value: "ubuntu" } });
    expect((screen.getByRole("textbox", { name: "db kullanıcı adı" }) as HTMLInputElement).value).toBe("ubuntu");

    // Arama filtresi
    await fireEvent.input(screen.getByRole("searchbox", { name: "Sunucuları filtrele" }), { target: { value: "db" } });
    expect(screen.queryByRole("checkbox", { name: "web içe aktar" })).toBeNull();
    expect(box("db")).toBeTruthy();
    await fireEvent.input(screen.getByRole("searchbox", { name: "Sunucuları filtrele" }), { target: { value: "" } });

    // Tümünü seç / kaldır
    const selectAll = screen.getByRole("checkbox", { name: "Tümünü seç" }) as HTMLInputElement;
    await fireEvent.click(selectAll);
    expect(box("old").checked).toBe(true);
    expect(importBtn().textContent?.trim()).toBe("3 oturumu içe aktar");

    const deselectAll = screen.getByRole("checkbox", { name: "Seçimi kaldır" }) as HTMLInputElement;
    await fireEvent.click(deselectAll);
    expect(box("web").checked).toBe(false);
    expect(box("db").checked).toBe(false);
    expect(box("old").checked).toBe(false);

    // Form submit (Enter)
    await fireEvent.click(box("db"));
    const form = dialog().querySelector("form") as HTMLFormElement;
    expect(importBtn().type).toBe("submit");
    expect(importBtn().form).toBe(form);
    await fireEvent.submit(form);
    await flush();
    expect(m.argsOf("profile_save").map((a) => (a.profile as Profile).username)).toEqual(["ubuntu"]);
  });

  it("FileZilla parolalı oturumu auth=password ile içe aktarır ve parolayı kasaya kaydeder", async () => {
    const { m, onImported } = await setup({
      import_filezilla: () => [
        {
          name: "Yeni site",
          group: null,
          host: "45.155.124.237",
          port: 22,
          username: "test-xaxa",
          auth: "password",
          keyPath: null,
          password: "secret-pass",
        },
        {
          name: "Anahtarlı",
          group: "Prod",
          host: "key.example.com",
          port: 2222,
          username: "deploy",
          auth: "key",
          keyPath: "/home/u/.ssh/id_ed25519",
        },
      ],
      profile_save: (a) => ({
        ...(a.profile as object),
        id: (a.profile as Profile).name === "Yeni site" ? "fz-1" : "fz-2",
        hasSecret: false,
      }),
      secret_set: () => undefined,
    });

    await fireEvent.click(within(dialog()).getByRole("tab", { name: "FileZilla" }));
    await flush();

    expect(rowOf("Yeni site").textContent).toContain("Parola");
    expect(rowOf("Yeni site").textContent).not.toContain("secret-pass");
    expect(rowOf("Anahtarlı").textContent).toContain("/home/u/.ssh/id_ed25519");

    await fireEvent.click(importBtn());
    await flush();

    expect(m.argsOf("profile_save")).toEqual([
      {
        profile: {
          id: "",
          name: "Yeni site",
          group: null,
          protocol: "ssh",
          host: "45.155.124.237",
          port: 22,
          username: "test-xaxa",
          auth: "password",
          keyPath: null,
          jumpProfileId: null,
        },
      },
      {
        profile: {
          id: "",
          name: "Anahtarlı",
          group: "Prod",
          protocol: "ssh",
          host: "key.example.com",
          port: 2222,
          username: "deploy",
          auth: "key",
          keyPath: "/home/u/.ssh/id_ed25519",
          jumpProfileId: null,
        },
      },
    ]);
    expect(m.argsOf("secret_set")).toEqual([{ profileId: "fz-1", secret: "secret-pass" }]);
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(dialog().open).toBe(false);
  });

  it("WinSCP sekmesi dosya seçilince import_winscp ile oturumları yükler ve içe aktarır", async () => {
    const { m, onImported } = await setup({
      import_winscp: () => [
        {
          name: "WinSCP Box",
          group: "WinSCP",
          host: "winscp.example.com",
          port: 22,
          username: "ops",
          protocol: "ssh",
          auth: "password",
          keyPath: null,
          password: "wpass",
        },
      ],
      profile_save: (a) => ({ ...(a.profile as object), id: "ws-1", hasSecret: false }),
      secret_set: () => undefined,
    });

    await fireEvent.click(within(dialog()).getByRole("tab", { name: "WinSCP" }));
    await flush();
    expect(m.called("import_winscp")).toBe(false);

    vi.mocked(openDialog).mockResolvedValueOnce("/tmp/WinSCP.ini");
    await fireEvent.click(within(dialog()).getAllByRole("button", { name: "WinSCP.ini seç…" })[0]);
    await flush();

    expect(m.argsOf("import_winscp")).toEqual([{ path: "/tmp/WinSCP.ini" }]);
    expect(rowOf("WinSCP Box").textContent).toContain("ops@winscp.example.com:22");

    await fireEvent.click(importBtn());
    await flush();
    expect(m.argsOf("profile_save")).toEqual([
      {
        profile: {
          id: "",
          name: "WinSCP Box",
          group: "WinSCP",
          protocol: "ssh",
          host: "winscp.example.com",
          port: 22,
          username: "ops",
          auth: "password",
          keyPath: null,
          jumpProfileId: null,
        },
      },
    ]);
    expect(m.argsOf("secret_set")).toEqual([{ profileId: "ws-1", secret: "wpass" }]);
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(dialog().open).toBe(false);
  });

  it("FileZilla FTP satırı protocol='ftp' ile kaydedilir ve parolayı secret_set'e yazar", async () => {
    const { m, onImported } = await setup({
      import_filezilla: () => [
        {
          name: "FTP Arşiv",
          group: "Depo",
          host: "ftp.example.com",
          port: 21,
          username: "ftpuser",
          protocol: "ftp",
          auth: "password",
          keyPath: null,
          password: "ftp-secret",
        },
      ],
      profile_save: (a) => ({ ...(a.profile as object), id: "ftp-1", hasSecret: false }),
      secret_set: () => undefined,
    });

    await fireEvent.click(within(dialog()).getByRole("tab", { name: "FileZilla" }));
    await flush();

    await fireEvent.click(importBtn());
    await flush();

    expect(m.argsOf("profile_save")).toEqual([
      {
        profile: {
          id: "",
          name: "FTP Arşiv",
          group: "Depo",
          protocol: "ftp",
          host: "ftp.example.com",
          port: 21,
          username: "ftpuser",
          auth: "password",
          keyPath: null,
          jumpProfileId: null,
        },
      },
    ]);
    expect(m.argsOf("secret_set")).toEqual([{ profileId: "ftp-1", secret: "ftp-secret" }]);
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(dialog().open).toBe(false);
  });

  describe("MobaXterm", () => {
    const mobaHost = {
      name: "172.16.33.120 (clubs)",
      group: null,
      host: "172.16.33.120",
      port: 22,
      username: "root",
      protocol: "ssh",
      auth: "password",
      keyPath: null,
    };
    const mobaTab = () => within(dialog()).getByRole("tab", { name: "MobaXterm" });
    afterEach(() => vi.restoreAllMocks());

    it("Windows'ta sekme açılınca dosya seçmeden yüklenir; ana parola ile yeniden çözülür", async () => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
      const { m } = await setup({ import_mobaxterm: () => [mobaHost] });
      await fireEvent.click(mobaTab());
      await flush();
      expect(m.argsOf("import_mobaxterm")).toEqual([{ path: null, masterPassword: null }]);
      expect(rowOf("172.16.33.120 (clubs)").textContent).toContain("root@172.16.33.120:22");

      const master = screen.getByLabelText("MobaXterm ana parolası (isteğe bağlı)");
      expect(document.getElementById(master.getAttribute("aria-describedby")!)?.textContent).toMatch(/ana parolasıyla/);
      await fireEvent.input(master, { target: { value: "yanlis" } });
      await fireEvent.click(within(dialog()).getByRole("button", { name: "Çöz" }));
      await flush();
      expect(m.argsOf("import_mobaxterm").at(-1)).toEqual({ path: null, masterPassword: "yanlis" });
      // Çözülemeyen parola içe aktarmayı engellemez; yalnız bilgi verilir
      expect(toastList()).toEqual([["info", expect.stringMatching(/Hiç parola çözülemedi/)]]);
      expect(importBtn().disabled).toBe(false);
    });

    it("Windows dışında otomatik okuma yapılmaz", async () => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
      const { m } = await setup({ import_mobaxterm: () => [mobaHost] });
      await fireEvent.click(mobaTab());
      await flush();
      expect(m.called("import_mobaxterm")).toBe(false);
      expect(within(dialog()).getByText(/dosyası seçin/)).toBeTruthy();
    });

    it("seçilen dosyada oturum yoksa ilk durumdan farklı ileti gösterilir", async () => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
      const { m } = await setup({ import_mobaxterm: () => [] });
      await fireEvent.click(mobaTab());
      await flush();
      vi.mocked(openDialog).mockResolvedValueOnce("/tmp/bos.mxtsessions");
      await fireEvent.click(within(dialog()).getAllByRole("button", { name: ".mxtsessions / .ini seç…" })[0]);
      await flush();
      expect(m.argsOf("import_mobaxterm")).toEqual([{ path: "/tmp/bos.mxtsessions", masterPassword: null }]);
      expect(within(dialog()).getByText(/Bu kaynakta SSH\/SFTP oturumu bulunamadı.*Sessions > Export/)).toBeTruthy();
    });
  });

  it("parola kaydı başarısızsa profil tekrar denemede kopyalanmaz; hata ayrıca bildirilir", async () => {
    const { m, onImported } = await setup({
      import_filezilla: () => [
        { name: "Site", group: null, host: "s.example", port: 22, username: "u", auth: "password", keyPath: null, password: "pw" },
      ],
      secret_set: () => Promise.reject("Kasa kilitli"),
    });
    await fireEvent.click(within(dialog()).getByRole("tab", { name: "FileZilla" }));
    await flush();
    await fireEvent.click(importBtn());
    await flush();
    expect(m.argsOf("profile_save")).toHaveLength(1);
    expect(box("Site").checked).toBe(false);
    expect(within(rowOf("Site")).getByText("Zaten var")).toBeTruthy();
    expect(within(rowOf("Site")).getByText("Oturum kaydedildi ama parola kaydedilemedi: Kasa kilitli")).toBeTruthy();
    expect(toastList()).toEqual([
      ["success", "1 oturum içe aktarıldı"],
      ["error", "Parola kaydedilemedi: 1 oturum. Parolayı oturum düzenleyiciden girin."],
    ]);
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(dialog().open).toBe(true);
    expect(importBtn().disabled).toBe(true);
  });

  describe("ProxyJump", () => {
    const jumpHosts: SshConfigHost[] = [
      { alias: "app", host: "10.0.0.9", port: 22, username: "u", keyPath: null, proxyJump: "bastion" },
      { alias: "bastion", host: "b.example", port: 22, username: "u", keyPath: null, proxyJump: null },
      { alias: "eski", host: "10.0.0.8", port: 22, username: "u", keyPath: null, proxyJump: "admin@OLD.example.com:22" },
      { alias: "zincir", host: "10.0.0.7", port: 22, username: "u", keyPath: null, proxyJump: "bastion,app" },
      { alias: "yok", host: "10.0.0.6", port: 22, username: "u", keyPath: null, proxyJump: "bilinmeyen" },
    ];
    let n = 0;
    const save = (a: Record<string, unknown>) => ({ ...(a.profile as object), id: `id-${(a.profile as Profile).name}-${++n}`, hasSecret: false });

    it("atlama sunucusu önce kaydedilir; aynı içe aktarımdaki takma ada ya da kayıtlı profile bağlanır", async () => {
      const { m } = await setup({ ssh_config_hosts: () => jumpHosts, profile_save: save });
      expect(within(rowOf("yok")).getByText("ProxyJump (bilinmeyen) içe aktarılmadı: eşleşen oturum yok")).toBeTruthy();
      expect(within(rowOf("zincir")).getByText(/yalnızca ilk atlama \(bastion\)/)).toBeTruthy();
      expect(within(rowOf("app")).queryByText(/ProxyJump/)).toBeNull();
      await fireEvent.click(importBtn());
      await flush();
      const saved = m.argsOf("profile_save").map((a) => [(a.profile as Profile).name, (a.profile as Profile).jumpProfileId]);
      expect(saved).toEqual([
        ["bastion", null],
        ["eski", "p1"],
        ["yok", null],
        ["app", expect.stringMatching(/^id-bastion-/)],
        ["zincir", expect.stringMatching(/^id-bastion-/)],
      ]);
    });

    it("atlama satırı seçilmezse uyarı gösterilir ve bağlanmaz", async () => {
      const { m } = await setup({ ssh_config_hosts: () => jumpHosts.slice(0, 2), profile_save: save });
      await fireEvent.click(box("bastion"));
      expect(within(rowOf("app")).getByText(/ProxyJump \(bastion\) içe aktarılmadı/)).toBeTruthy();
      await fireEvent.click(importBtn());
      await flush();
      expect(m.argsOf("profile_save").map((a) => (a.profile as Profile).jumpProfileId)).toEqual([null]);
    });
  });

  it("erişilebilirlik: liste, hata ve boş durumlarda denetimlerin adı var", async () => {
    await setup();
    expectAccessibleNames(document.body);
    await fireEvent.click(importBtn());
    expectAccessibleNames(document.body);
  });
});
