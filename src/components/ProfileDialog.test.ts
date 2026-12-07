import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { open as openFile } from "@tauri-apps/plugin-dialog";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Profile } from "../lib/api";
import { app } from "../lib/app.svelte";
import { toasts } from "../lib/toast.svelte";
import ProfileDialog from "./ProfileDialog.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi } from "./test-utils";

// settings.svelte.ts modül yüklenirken matchMedia kullanır; jsdom'da yok
vi.hoisted(() => {
  window.matchMedia ??= ((q: string) =>
    ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
});
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));

const prof = (o: Partial<Profile> & { id: string }): Profile => ({
  name: o.id,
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

const field = (label: string | RegExp) => screen.getByLabelText(label) as HTMLInputElement;
const type = (label: string | RegExp, value: string) => fireEvent.input(field(label), { target: { value } });
const btn = (name: string | RegExp) => screen.getByRole("button", { name });
const submit = async () => {
  await fireEvent.click(btn("Kaydet"));
  await flush();
};
const dialogOpen = () => (document.querySelector("dialog") as HTMLDialogElement).open;

async function fillValid(): Promise<void> {
  await type("Ad", "  Web  ");
  await type("Sunucu", " web.example.com ");
  await type("Port", "2222");
  await type("Kullanıcı adı", " deploy ");
}

let api: ReturnType<typeof mockApi>;
let savedProfile: Profile;

beforeEach(() => {
  app.profiles = [];
  toasts.length = 0;
  vi.mocked(openFile).mockReset();
  savedProfile = prof({ id: "new-id", name: "Web" });
  api = mockApi({
    profile_save: () => savedProfile,
    profiles_list: () => [savedProfile],
  });
});
afterEach(() => clearMocks());

describe("ProfileDialog — yeni oturum", () => {
  it("başlık ve varsayılanlar: port 22, Parola seçili, atlama yok", () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    expect(screen.getByRole("dialog", { name: "Yeni SSH oturumu" })).toBeTruthy();
    expect(field("Port").value).toBe("22");
    expect(btn("Parola").getAttribute("aria-pressed")).toBe("true");
    expect(btn("Özel anahtar").getAttribute("aria-pressed")).toBe("false");
    expect((screen.getByLabelText("Atlama sunucusu (ProxyJump)") as HTMLSelectElement).value).toBe("");
    expect(screen.queryByText("Kasada kayıtlı parola var")).toBeNull();
  });

  it("boş formda hata gösterilmez; Kaydet zorunlu alan hatalarını gösterir ve kaydetmez", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    expect(screen.queryByText("Ad gerekli")).toBeNull();
    await submit();
    expect(screen.getByText("Ad gerekli")).toBeTruthy();
    expect(screen.getByText("Sunucu gerekli")).toBeTruthy();
    expect(screen.getByText("Kullanıcı adı gerekli")).toBeTruthy();
    expect(field("Ad").getAttribute("aria-invalid")).toBe("true");
    expect(field("Ad").getAttribute("aria-describedby")).toBe("pf-name-err");
    expect(field("Port").getAttribute("aria-invalid")).toBe("false");
    expect(api.called("profile_save")).toBe(false);
    expect(dialogOpen()).toBe(true);
  });

  it("yalnızca boşluktan oluşan alanlar boş sayılır; sunucu adresinde boşluk reddedilir", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await type("Ad", "   ");
    await type("Sunucu", "a b");
    await type("Kullanıcı adı", "  ");
    await submit();
    expect(screen.getByText("Ad gerekli")).toBeTruthy();
    expect(screen.getByText("Sunucu adresi boşluk içeremez")).toBeTruthy();
    expect(screen.getByText("Kullanıcı adı gerekli")).toBeTruthy();
    expect(api.called("profile_save")).toBe(false);
  });

  it.each([
    ["0", true],
    ["65536", true],
    ["", true],
    ["1.5", true],
    ["1", false],
    ["65535", false],
  ])("port %j → hata: %s", async (value, invalid) => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await type("Port", value);
    const port = field("Port");
    await submit();
    expect(!!screen.queryByText("Port 1–65535 arasında olmalı")).toBe(invalid);
    expect(port.getAttribute("aria-invalid")).toBe(String(invalid));
    expect(api.called("profile_save")).toBe(!invalid);
    if (!invalid) expect(api.argsOf("profile_save")[0].profile).toMatchObject({ port: Number(value) });
  });

  it.each([
    ["", null],
    ["0", 0],
    ["5", 5],
    ["3600", 3600],
    ["3", undefined],
    ["3601", undefined],
  ])("keepalive %j → kaydedilen: %s (undefined = hata)", async (value, expected) => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await type(/KeepAlive/, value);
    await submit();
    expect(api.called("profile_save")).toBe(expected !== undefined);
    if (expected !== undefined) expect(api.argsOf("profile_save")[0].profile).toMatchObject({ keepaliveSecs: expected });
    else expect(field(/KeepAlive/).getAttribute("aria-invalid")).toBe("true");
  });

  it("hata düzeltilince mesaj kalkar", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await submit();
    await type("Ad", "x");
    expect(screen.queryByText("Ad gerekli")).toBeNull();
    expect(field("Ad").getAttribute("aria-invalid")).toBe("false");
  });

  it("kimlik doğrulama yöntemi değişince ilgili alanlar gösterilir/gizlenir", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    // Parola
    expect(screen.queryByLabelText("Özel anahtar dosyası")).toBeNull();
    expect(screen.getByRole("checkbox", { name: "Parolayı kasaya kaydet" })).toBeTruthy();

    await fireEvent.click(btn("Özel anahtar"));
    expect(btn("Özel anahtar").getAttribute("aria-pressed")).toBe("true");
    expect(btn("Parola").getAttribute("aria-pressed")).toBe("false");
    expect(field("Özel anahtar dosyası")).toBeTruthy();
    expect(within(field("Özel anahtar dosyası").parentElement!).getByRole("button", { name: "Gözat" })).toBeTruthy();
    const cb = screen.getByRole("checkbox", { name: "Anahtar parolasını kasaya kaydet" });
    await fireEvent.click(cb);
    expect(field("Anahtar parolası").type).toBe("password");

    await fireEvent.click(btn("SSH agent"));
    expect(screen.queryByLabelText("Özel anahtar dosyası")).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /kasaya kaydet/ })).toBeNull();
    expect(screen.queryByLabelText(/parola/i)).toBeNull();
    expect(screen.getByText("Çalışan SSH agent'taki anahtarlar kullanılır.")).toBeTruthy();

    await fireEvent.click(btn("Parola"));
    expect(screen.queryByText("Çalışan SSH agent'taki anahtarlar kullanılır.")).toBeNull();
    expect(field("Parola").type).toBe("password");
  });

  it("özel anahtar seçiliyken dosya yolu zorunlu", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await fireEvent.click(btn("Özel anahtar"));
    await submit();
    expect(screen.getByText("Özel anahtar dosyası gerekli")).toBeTruthy();
    expect(field("Özel anahtar dosyası").getAttribute("aria-invalid")).toBe("true");
    expect(api.called("profile_save")).toBe(false);
  });

  it("Gözat: seçilen dosya yolu alana yazılır; vazgeçilirse alan değişmez", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fireEvent.click(btn("Özel anahtar"));
    const browseKey = () => within(field("Özel anahtar dosyası").parentElement!).getByRole("button", { name: "Gözat" });
    vi.mocked(openFile).mockResolvedValueOnce("/home/u/.ssh/id_ed25519");
    await fireEvent.click(browseKey());
    await flush();
    expect(openFile).toHaveBeenCalledWith({ title: "Özel anahtar seç", multiple: false, directory: false });
    expect(field("Özel anahtar dosyası").value).toBe("/home/u/.ssh/id_ed25519");

    vi.mocked(openFile).mockResolvedValueOnce(null);
    await fireEvent.click(browseKey());
    await flush();
    expect(field("Özel anahtar dosyası").value).toBe("/home/u/.ssh/id_ed25519");
  });

  it("Gözat hatası bildirim olarak gösterilir", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fireEvent.click(btn("Özel anahtar"));
    vi.mocked(openFile).mockRejectedValueOnce("izin yok");
    await fireEvent.click(within(field("Özel anahtar dosyası").parentElement!).getByRole("button", { name: "Gözat" }));
    await flush();
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["error", "izin yok"]]);
  });

  it("kaydet: profile_save'e kırpılmış tam nesne gider; ardından liste yenilenir, onsaved çağrılır, diyalog kapanır", async () => {
    const onsaved = vi.fn();
    const onclose = vi.fn();
    render(ProfileDialog, { profile: null, onsaved, onclose });
    await fillValid();
    await type("Grup", "   ");
    await submit();
    expect(api.argsOf("profile_save")).toEqual([
      {
        profile: {
          id: "",
          name: "Web",
          group: null,
          protocol: "ssh",
          host: "web.example.com",
          port: 2222,
          username: "deploy",
          auth: "password",
          keyPath: null,
          certPath: null,
          proxy: null,
          jumpProfileId: null,
          color: null,
          favorite: false,
          startupCommand: null,
          forwardAgent: false,
          keepaliveSecs: null,
          compression: false,
          tunnels: [],
        },
      },
    ]);
    expect(api.called("secret_set")).toBe(false);
    expect(api.called("profiles_list")).toBe(true);
    expect(app.profiles).toEqual([savedProfile]);
    expect(onsaved).toHaveBeenCalledWith(savedProfile);
    expect(onclose).toHaveBeenCalledTimes(1);
    expect(dialogOpen()).toBe(false);
    expect(toasts.map((t) => t.message)).toContain("Oturum kaydedildi");
  });

  it("kaydet: anahtar yöntemi, grup ve atlama sunucusu yüke yansır", async () => {
    app.profiles = [prof({ id: "bastion", name: "Bastion" })];
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await type("Grup", " Prod ");
    await fireEvent.change(screen.getByLabelText("Atlama sunucusu (ProxyJump)"), { target: { value: "bastion" } });
    await fireEvent.click(btn("Özel anahtar"));
    await type("Özel anahtar dosyası", " ~/.ssh/id_rsa ");
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toEqual({
      id: "",
      name: "Web",
      group: "Prod",
      protocol: "ssh",
      host: "web.example.com",
      port: 2222,
      username: "deploy",
      auth: "key",
      keyPath: "~/.ssh/id_rsa",
      certPath: null,
      proxy: null,
      jumpProfileId: "bastion",
      color: null,
      favorite: false,
      startupCommand: null,
      forwardAgent: false,
      keepaliveSecs: null,
      compression: false,
      tunnels: [],
    });
  });

  it("anahtar yolu girilip parola yöntemine dönülürse keyPath null gider", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await fireEvent.click(btn("Özel anahtar"));
    await type("Özel anahtar dosyası", "/k");
    await fireEvent.click(btn("SSH agent"));
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({ auth: "agent", keyPath: null });
  });

  it("kasaya kaydet işaretliyse parola kaydedilen profilin kimliğiyle secret_set'e gider", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await fireEvent.click(screen.getByRole("checkbox", { name: "Parolayı kasaya kaydet" }));
    await type("Parola", "s3cret");
    await submit();
    expect(api.argsOf("secret_set")).toEqual([{ profileId: "new-id", secret: "s3cret" }]);
  });

  it.each([
    ["kasaya kaydet işareti kaldırılırsa", () => fireEvent.click(screen.getByRole("checkbox", { name: "Parolayı kasaya kaydet" }))],
    ["SSH agent seçilirse", () => fireEvent.click(btn("SSH agent"))],
  ])("parola yazıldıktan sonra %s secret_set çağrılmaz", async (_, after) => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await fireEvent.click(screen.getByRole("checkbox", { name: "Parolayı kasaya kaydet" }));
    await type("Parola", "s3cret");
    await after();
    expect(screen.queryByLabelText("Parola")).toBeNull();
    await submit();
    expect(api.called("profile_save")).toBe(true);
    expect(api.called("secret_set")).toBe(false);
  });

  it("profile_save hatası: bildirim gösterilir, diyalog açık kalır, Kaydet yeniden etkin olur", async () => {
    const onsaved = vi.fn();
    api = mockApi({
      profile_save: () => {
        throw "Ad zaten kullanılıyor";
      },
    });
    render(ProfileDialog, { profile: null, onsaved, onclose: vi.fn() });
    await fillValid();
    await submit();
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["error", "Ad zaten kullanılıyor"]]);
    expect(onsaved).not.toHaveBeenCalled();
    expect(dialogOpen()).toBe(true);
    expect((btn("Kaydet") as HTMLButtonElement).disabled).toBe(false);
  });

  it("parola kaydı başarısız olursa tekrar denemede aynı profil güncellenir (kopya oluşmaz)", async () => {
    let fail = true;
    api = mockApi({
      profile_save: () => savedProfile,
      profiles_list: () => [savedProfile],
      secret_set: () => {
        if (fail) throw "kasa hatası";
      },
    });
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await fireEvent.click(screen.getByRole("checkbox", { name: "Parolayı kasaya kaydet" }));
    await type("Parola", "pw");
    await submit();
    expect(dialogOpen()).toBe(true);
    fail = false;
    await submit();
    expect(api.argsOf("profile_save").map((a) => (a.profile as Profile).id)).toEqual(["", "new-id"]);
    expect(api.argsOf("secret_set")).toEqual([
      { profileId: "new-id", secret: "pw" },
      { profileId: "new-id", secret: "pw" },
    ]);
    expect(dialogOpen()).toBe(false);
  });

  it("Kaydet bekleme sırasında devre dışı", async () => {
    let release!: (p: Profile) => void;
    api = mockApi({ profile_save: () => new Promise<Profile>((r) => (release = r)), profiles_list: () => [] });
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await submit();
    expect((btn("Kaydet") as HTMLButtonElement).disabled).toBe(true);
    release(savedProfile);
    await flush();
    expect(dialogOpen()).toBe(false);
  });

  it("taslak (hızlı bağlantı) alanları doldurur ama yeni oturum olarak kaydeder", async () => {
    render(ProfileDialog, {
      profile: null,
      draft: { id: "yoksayılır", host: "h.example", port: 2200, username: "u", name: "h" },
      onclose: vi.fn(),
    });
    expect(screen.getByRole("dialog", { name: "Yeni SSH oturumu" })).toBeTruthy();
    expect(field("Sunucu").value).toBe("h.example");
    expect(field("Port").value).toBe("2200");
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({ id: "", host: "h.example", port: 2200, username: "u" });
  });

  it("Vazgeç diyaloğu kaydetmeden kapatır", async () => {
    const onclose = vi.fn();
    render(ProfileDialog, { profile: null, onclose });
    await fireEvent.click(btn("Vazgeç"));
    await tick();
    expect(dialogOpen()).toBe(false);
    expect(onclose).toHaveBeenCalledTimes(1);
    expect(api.called("profile_save")).toBe(false);
  });

  it("protokol FTP / Telnet olarak değiştirilince varsayılan port güncellenir ve protocol kaydedilir", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    const proto = screen.getByLabelText("Protokol") as HTMLSelectElement;
    expect(field("Port").value).toBe("22");

    await fireEvent.change(proto, { target: { value: "ftp" } });
    expect(field("Port").value).toBe("21");
    await type("Ad", "Dosya Sunucusu");
    await type("Sunucu", "ftp.example.com");
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({
      name: "Dosya Sunucusu",
      protocol: "ftp",
      host: "ftp.example.com",
      port: 21,
      auth: "password",
    });

    clearMocks();
    api = mockApi({
      profile_save: () => prof({ id: "t1", name: "Switch", protocol: "telnet", port: 23 }),
      profiles_list: () => [],
    });
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    const proto2 = screen.getAllByLabelText("Protokol").at(-1) as HTMLSelectElement;
    await fireEvent.change(proto2, { target: { value: "telnet" } });
    expect((screen.getAllByLabelText("Port").at(-1) as HTMLInputElement).value).toBe("23");
    await fireEvent.input(screen.getAllByLabelText("Ad").at(-1)!, { target: { value: "Switch" } });
    await fireEvent.input(screen.getAllByLabelText("Sunucu").at(-1)!, { target: { value: "192.0.2.1" } });
    await fireEvent.click(screen.getAllByRole("button", { name: "Kaydet" }).at(-1)!);
    await flush();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({
      name: "Switch",
      protocol: "telnet",
      host: "192.0.2.1",
      port: 23,
    });
  });

  it("erişilebilirlik: tüm denetimlerin adı var (parola ve anahtar görünümü)", async () => {
    app.profiles = [prof({ id: "a" })];
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fireEvent.click(screen.getByRole("checkbox", { name: "Parolayı kasaya kaydet" }));
    expectAccessibleNames(document.body);
    await fireEvent.click(btn("Özel anahtar"));
    expectAccessibleNames(document.body);
  });
});

describe("ProfileDialog — grup seçici", () => {
  const box = () => screen.getByRole("combobox", { name: "Grup" }) as HTMLInputElement;
  const optionNames = () => within(screen.getByRole("listbox")).getAllByRole("option").map((o) => o.textContent?.trim());

  beforeEach(() => {
    app.profiles = [prof({ id: "a", group: "Prod" }), prof({ id: "b", group: "Dev" }), prof({ id: "c", group: "Prod" })];
  });

  it("ok tuşlarıyla açılır, Enter seçer ve formu göndermez; Esc yalnızca listeyi kapatır", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    expect(box().getAttribute("aria-expanded")).toBe("false");
    await fireEvent.keyDown(box(), { key: "ArrowDown" });
    expect(box().getAttribute("aria-expanded")).toBe("true");
    expect(optionNames()).toEqual(["Grupsuz", "Dev", "Prod"]);
    expect(box().getAttribute("aria-controls")).toBe(screen.getByRole("listbox").id);
    await fireEvent.keyDown(box(), { key: "ArrowDown" });
    expect(box().getAttribute("aria-activedescendant")).toBe(screen.getByRole("option", { name: "Dev" }).id);
    expect(screen.getByRole("option", { name: "Dev" }).getAttribute("aria-selected")).toBe("true");
    await fireEvent.keyDown(box(), { key: "Enter" });
    expect(box().value).toBe("Dev");
    expect(box().getAttribute("aria-expanded")).toBe("false");
    expect(api.called("profile_save")).toBe(false);

    await fireEvent.keyDown(box(), { key: "ArrowUp" });
    // Esc açık listeyi kapatır; varsayılanı engellenir, böylece pencere kapanmaz
    expect(await fireEvent.keyDown(box(), { key: "Escape" })).toBe(false);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(dialogOpen()).toBe(true);
  });

  it("yazınca büyük/küçük harf duyarsız süzer; yeni ad için oluşturma seçeneği sunar ve kaydeder", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fireEvent.input(box(), { target: { value: "pro" } });
    expect(optionNames()).toEqual(["Grupsuz", "Prod", '"pro" grubunu oluştur']);
    // İlk eşleşme etkin: Enter onu seçer
    expect(screen.getByRole("option", { name: "Prod" }).getAttribute("aria-selected")).toBe("true");
    await fireEvent.input(box(), { target: { value: "prod" } });
    expect(optionNames()).toEqual(["Grupsuz", "Prod"]);
    await fireEvent.input(box(), { target: { value: "Staging" } });
    expect(optionNames()).toEqual(["Grupsuz", '"Staging" grubunu oluştur']);
    await fireEvent.keyDown(box(), { key: "Enter" });
    expect(box().value).toBe("Staging");
    // Fareyle seçim: Grupsuz alanı boşaltır
    await fireEvent.click(box());
    await fireEvent.click(screen.getByRole("option", { name: "Grupsuz" }));
    expect(box().value).toBe("");
    await fireEvent.click(box());
    await fireEvent.click(screen.getByRole("option", { name: "Prod" }));
    expect(box().value).toBe("Prod");
    await fireEvent.blur(box());
    expect(screen.queryByRole("listbox")).toBeNull();

    await fillValid();
    await submit();
    expect((api.argsOf("profile_save")[0] as { profile: Profile }).profile.group).toBe("Prod");
  });
});

describe("ProfileDialog — atlama sunucusu listesi", () => {
  const options = () =>
    [...(screen.getByLabelText("Atlama sunucusu (ProxyJump)") as HTMLSelectElement).options].map((o) => o.value);

  it("profilin kendisi ve döngü oluşturan profiller listelenmez (çoklu atlama desteklenir)", () => {
    const self = prof({ id: "self" });
    app.profiles = [self, prof({ id: "a" }), prof({ id: "b", jumpProfileId: "a" }), prof({ id: "c", jumpProfileId: "self" })];
    render(ProfileDialog, { profile: self, onclose: vi.fn() });
    expect(options()).toEqual(["", "a", "b"]);
    expect(screen.getByRole("option", { name: "a (root@a.example.com)" })).toBeTruthy();
  });

  it("şu an seçili atlama sunucusu sonradan atlama kullanmaya başlamışsa yine listede kalır", () => {
    const self = prof({ id: "self", jumpProfileId: "b" });
    app.profiles = [self, prof({ id: "a" }), prof({ id: "b", jumpProfileId: "a" })];
    render(ProfileDialog, { profile: self, onclose: vi.fn() });
    expect(options()).toEqual(["", "a", "b"]);
    expect((screen.getByLabelText("Atlama sunucusu (ProxyJump)") as HTMLSelectElement).value).toBe("b");
  });

  it("başkalarının atlama sunucusu olan profilde de çoklu atlama seçilebilir (döngü hariç)", async () => {
    const self = prof({ id: "self", jumpProfileId: "a" });
    app.profiles = [self, prof({ id: "a" }), prof({ id: "child", jumpProfileId: "self" })];
    api = mockApi({ profile_save: () => self, profiles_list: () => app.profiles });
    render(ProfileDialog, { profile: self, onclose: vi.fn() });
    const sel = screen.getByLabelText("Atlama sunucusu (ProxyJump)") as HTMLSelectElement;
    expect(sel.disabled).toBe(false);
    expect(options()).toEqual(["", "a"]);
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({ id: "self", jumpProfileId: "a" });
  });
});

describe("ProfileDialog — düzenleme", () => {
  const existing = prof({
    id: "p1",
    name: "DB",
    group: "Prod",
    host: "db.example.com",
    port: 2022,
    username: "admin",
    auth: "key",
    keyPath: "/k/id",
    hasSecret: true,
  });

  it("başlık ve alanlar mevcut profilden doldurulur; kayıt aynı kimlikle gider", async () => {
    savedProfile = existing;
    render(ProfileDialog, { profile: existing, onclose: vi.fn() });
    expect(screen.getByRole("dialog", { name: "Oturumu düzenle" })).toBeTruthy();
    expect(field("Ad").value).toBe("DB");
    expect(field("Grup").value).toBe("Prod");
    expect(field("Sunucu").value).toBe("db.example.com");
    expect(field("Port").value).toBe("2022");
    expect(field("Kullanıcı adı").value).toBe("admin");
    expect(btn("Özel anahtar").getAttribute("aria-pressed")).toBe("true");
    expect(field("Özel anahtar dosyası").value).toBe("/k/id");
    await submit();
    expect(api.argsOf("profile_save")).toEqual([
      {
        profile: {
          id: "p1",
          name: "DB",
          group: "Prod",
          protocol: "ssh",
          host: "db.example.com",
          port: 2022,
          username: "admin",
          auth: "key",
          keyPath: "/k/id",
          certPath: null,
          proxy: null,
          jumpProfileId: null,
          color: null,
          favorite: false,
          startupCommand: null,
          forwardAgent: false,
          keepaliveSecs: null,
          compression: false,
          tunnels: [],
        },
      },
    ]);
  });

  it("kayıtlı parola rozeti gösterilir; 2 adımlı onay → secret_clear, rozet kalkar, liste yenilenir", async () => {
    render(ProfileDialog, { profile: existing, onclose: vi.fn() });
    expect(screen.getByText("Kasada kayıtlı parola var")).toBeTruthy();
    await fireEvent.click(btn("Kayıtlı parolayı sil"));
    expect(api.called("secret_clear")).toBe(false);
    await fireEvent.click(btn("İptal"));
    expect(api.called("secret_clear")).toBe(false);
    await fireEvent.click(btn("Kayıtlı parolayı sil"));
    await fireEvent.click(btn("Sil"));
    await flush();
    expect(api.argsOf("secret_clear")).toEqual([{ profileId: "p1" }]);
    expect(api.called("profiles_list")).toBe(true);
    expect(screen.queryByText("Kasada kayıtlı parola var")).toBeNull();
    expect(toasts.map((t) => t.message)).toContain("Kayıtlı parola silindi");
  });

  it("parola silme hatası: rozet kalır, hata bildirilir", async () => {
    mockApi({
      secret_clear: () => {
        throw "kasa kilitli";
      },
    });
    render(ProfileDialog, { profile: existing, onclose: vi.fn() });
    await fireEvent.click(btn("Kayıtlı parolayı sil"));
    await fireEvent.click(btn("Sil"));
    await flush();
    expect(screen.getByText("Kayıtlı parola silinsin mi?")).toBeTruthy();
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["error", "kasa kilitli"]]);
  });

  it("Ctrl+S kısayolu profili kaydeder", async () => {
    savedProfile = existing;
    render(ProfileDialog, { profile: existing, onclose: vi.fn() });
    await fireEvent.keyDown(window, { key: "s", code: "KeyS", ctrlKey: true });
    await flush();
    expect(api.called("profile_save")).toBe(true);
    expect(dialogOpen()).toBe(false);
  });

  it("Kaydet ve bağlan profili kaydeder ve SSH sekmesi açar", async () => {
    app.tabs = [];
    app.order = [];
    api = mockApi({
      profile_save: () => savedProfile,
      profiles_list: () => [savedProfile],
      ssh_connect: () => ({ status: "connected", connId: "c-new" }),
    });
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await fireEvent.click(btn("Kaydet ve Bağlan"));
    await flush();
    expect(api.called("profile_save")).toBe(true);
    expect(api.called("ssh_connect")).toBe(true);
    expect(dialogOpen()).toBe(false);
  });

  it("kaydedilmemiş değişiklik varken kapatma onay uyarısı gösterir", async () => {
    const onclose = vi.fn();
    render(ProfileDialog, { profile: null, onclose });
    await type("Ad", "Değişti");
    await fireEvent.click(btn("Vazgeç"));
    await tick();
    expect(dialogOpen()).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("Kaydedilmemiş değişiklikler var");
    await fireEvent.click(btn("Düzenlemeye devam et"));
    expect(screen.queryByRole("alert")).toBeNull();
    await fireEvent.keyDown(document.body, { key: "Escape" });
    await tick();
    expect(dialogOpen()).toBe(true);
    await fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: "Vazgeç" }));
    await tick();
    expect(dialogOpen()).toBe(false);
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it(".pub uzantılı anahtar dosyasında uyarı gösterilir", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fireEvent.click(btn("Özel anahtar"));
    await type("Özel anahtar dosyası", "~/.ssh/id_ed25519.pub");
    expect(screen.getByRole("status").textContent).toContain(".pub");
  });

  it("kasaya kaydet işaretli ama parola boşsa doğrulama hatası verir", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await fireEvent.click(screen.getByRole("checkbox", { name: "Parolayı kasaya kaydet" }));
    await submit();
    expect(api.called("profile_save")).toBe(false);
    expect(screen.getByRole("alert").textContent).toContain("Kasaya kaydetmek için parola gerekli");
  });

  it("SSH agent yönteminde kayıtlı parola bölümü gösterilmez", async () => {
    render(ProfileDialog, { profile: existing, onclose: vi.fn() });
    await fireEvent.click(btn("SSH agent"));
    expect(screen.queryByText("Kasada kayıtlı parola var")).toBeNull();
  });

  it("erişilebilirlik: düzenleme görünümü", () => {
    render(ProfileDialog, { profile: existing, onclose: vi.fn() });
    expectAccessibleNames(document.body);
  });
});

describe("ProfileDialog — renk, favori, başlangıç komutu, tüneller, anahtar üretici", () => {
  it("diğer seçenekler yüke yansır; geçersiz tünel kaydı engeller ve bölümü açar", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fillValid();
    await fireEvent.click(screen.getByRole("radio", { name: "Kırmızı (canlı)" }));
    await fireEvent.click(screen.getByRole("checkbox", { name: "Favorilere sabitle" }));
    await type("Başlangıç komutu", "  tmux attach  ");
    await fireEvent.click(btn("Tünel ekle"));
    await submit();
    expect(api.called("profile_save")).toBe(false);
    expect(screen.getByText(/Her tünelde geçerli bir port olmalı/)).toBeTruthy();

    await type("Dinleme portu", "8080");
    await type("Hedef port", "5432");
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({
      color: "red",
      favorite: true,
      startupCommand: "tmux attach",
      tunnels: [{ kind: "local", bindHost: "127.0.0.1", bindPort: 8080, destHost: "localhost", destPort: 5432 }],
    });
  });

  it("renk radyo grubu ok tuşlarıyla seçilir; yalnız seçili renk sekme sırasındadır", async () => {
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    const radios = screen.getAllByRole("radio");
    expect(radios.map((r) => r.tabIndex)).toEqual(radios.map((_, i) => (i === 0 ? 0 : -1)));
    radios[0].focus();
    await fireEvent.keyDown(radios[0], { key: "ArrowRight" });
    await flush();
    expect(radios[1].getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(radios[1]);
    await fireEvent.keyDown(radios[1], { key: "ArrowLeft" });
    await fireEvent.keyDown(radios[0], { key: "ArrowLeft" });
    await flush();
    expect(radios.at(-1)!.getAttribute("aria-checked")).toBe("true");
  });

  it("mevcut profilin ek alanları korunur (kaydetmek renk ve tünelleri silmez)", async () => {
    const tunnels = [{ kind: "dynamic" as const, bindHost: "127.0.0.1", bindPort: 1080, destHost: null, destPort: null }];
    render(ProfileDialog, {
      profile: prof({ id: "p1", name: "DB", color: "green", favorite: true, startupCommand: "htop", tunnels }),
      onclose: vi.fn(),
    });
    await submit();
    expect(api.argsOf("profile_save")[0].profile).toMatchObject({ color: "green", favorite: true, startupCommand: "htop", tunnels });
  });

  it("Yeni anahtar: ssh_keygen çağrılır, anahtar yolu doldurulur ve açık anahtar gösterilir", async () => {
    api = mockApi({
      ssh_keygen: () => ({
        privatePath: "/home/u/.ssh/id_test",
        publicPath: "/home/u/.ssh/id_test.pub",
        publicKey: "ssh-ed25519 AAAA test",
        fingerprint: "SHA256:abc",
      }),
    });
    render(ProfileDialog, { profile: null, onclose: vi.fn() });
    await fireEvent.click(btn("Özel anahtar"));
    await fireEvent.click(btn("Yeni anahtar"));
    await type("Dosya adı", "id_test");
    await fireEvent.click(btn("Anahtar oluştur"));
    await flush();
    expect(api.argsOf("ssh_keygen")).toEqual([{ name: "id_test", passphrase: null }]);
    expect(field("Özel anahtar dosyası").value).toBe("/home/u/.ssh/id_test");
    expect(screen.getByText("ssh-ed25519 AAAA test")).toBeTruthy();
  });
});

