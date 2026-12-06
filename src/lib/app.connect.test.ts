// connectSsh durum makinesi: her ConnectResult durumu, diyaloglar, atlama sunucusu ve hatalar
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import type { ConnectRequest, ConnectResult, Profile } from "./api";
import { deferred, disposeApp, loadApp, settle, type AppCtx } from "./test-utils";

let a: AppCtx;

const base = (extra: Partial<ConnectRequest> = {}): ConnectRequest => ({
  host: "h",
  port: 22,
  username: "u",
  auth: "password",
  keyPath: null,
  profileId: "p1",
  secret: null,
  saveSecret: false,
  jumpProfileId: null,
  jumpSecret: null,
  ...extra,
});
const jump: Profile = {
  id: "j",
  name: "Atlama",
  group: null,
  host: "jh",
  port: 22,
  username: "ju",
  auth: "key",
  keyPath: "/k",
  jumpProfileId: null,
  hasSecret: false,
};
const hostKey = { host: "h", port: 2222, algorithm: "ssh-ed25519", fingerprint: "SHA256:yeni" };
const connected: ConnectResult = { status: "connected", connId: "c1" };

/** ssh_connect ve ssh_auth_respond sırayla bu sonuçları döner (Error → ret) */
function script(connect: (ConnectResult | Error)[], respond: (ConnectResult | Error)[] = []) {
  const next = (q: (ConnectResult | Error)[]) => () => {
    const r = q.shift();
    if (!r) throw new Error("beklenmeyen çağrı");
    return r instanceof Error ? Promise.reject(r.message) : r;
  };
  a.io.handlers.ssh_connect = next(connect);
  a.io.handlers.ssh_auth_respond = next(respond);
}
const reqs = () => a.io.of("ssh_connect").map((x) => x.req as ConnectRequest);

/** Açık diyaloğu bekler, türünü ve içeriğini doğrular, yanıtlar */
async function reply(expected: Record<string, unknown>, value: unknown) {
  await settle();
  const p = a.prompt.current;
  expect(p).toMatchObject(expected);
  a.answer(p!, value);
}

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
});

describe("connected", () => {
  it("kapanan FTP sekmesi yeniden bağlanır ve eski kapanış olayı yeni oturumu etkilemez", async () => {
    a.io.handlers.ftp_connect = () => "ftp1";
    a.io.handlers.ftp_disconnect = () => null;
    await a.openProfile({ ...jump, protocol: "ftp", port: 21 });
    const tab = a.app.tabs[0]!;
    expect(a.tabStatus(tab)).toBe("connected");

    const closed = { connId: "ftp1", reason: "err.sftp.timeout" };
    a.handleFtpClosed(closed);
    expect(a.tabStatus(tab)).toBe("closed");
    expect(a.toasts).toHaveLength(1);

    a.io.handlers.ftp_connect = () => "ftp2";
    await a.connectFtpTab(tab);
    a.handleFtpClosed(closed);
    expect(tab.connId).toBe("ftp2");
    expect(a.tabStatus(tab)).toBe("connected");
    expect(a.toasts).toHaveLength(1);
  });

  it("doğrudan bağlanır; ilk istekte gizli bilgi yok", async () => {
    script([connected]);
    expect(await a.connectSsh(base({ secret: "sızmasın", saveSecret: true, jumpSecret: "x" }), "Sunucu")).toBe("c1");
    expect(reqs()).toEqual([base()]);
    expect(a.prompt.current).toBeNull();
    expect(a.io.of("profiles_list")).toEqual([]);
  });

  it("bağlantı yanıtından önce kapanan oturumu canlı göstermez", async () => {
    const opening = deferred<ConnectResult>();
    a.io.handlers.ssh_connect = () => opening.promise;
    a.quickConnect("u@h");
    await settle();
    expect(reqs()).toHaveLength(1);

    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    opening.resolve(connected);
    await settle();

    expect(a.app.connections.c1).toBeUndefined();
    expect(a.app.tabs.some((tab) => tab.connId === "c1")).toBe(false);
  });
});

describe("host anahtarı", () => {
  it("bilinmeyen anahtar güvenilince kaydedilip yeniden bağlanılır", async () => {
    script([{ status: "hostKeyUnknown", ...hostKey }, connected]);
    const p = a.connectSsh(base(), "Sunucu");
    await reply({ type: "hostKeyUnknown", info: { status: "hostKeyUnknown", ...hostKey } }, true);
    expect(await p).toBe("c1");
    expect(a.io.of("ssh_trust_host_key")).toEqual([{ host: "h", port: 2222, fingerprint: "SHA256:yeni", replace: false }]);
    expect(reqs()).toHaveLength(2);
  });

  it("değişmiş anahtar önceki parmak iziyle gösterilir; onaylanınca yerine konur", async () => {
    script([{ status: "hostKeyChanged", previousFingerprint: "SHA256:eski", ...hostKey }, connected]);
    const p = a.connectSsh(base(), "Sunucu");
    await reply({ type: "hostKeyChanged", previous: "SHA256:eski", info: { fingerprint: "SHA256:yeni" } }, true);
    expect(await p).toBe("c1");
    expect(a.io.of("ssh_trust_host_key")).toEqual([{ host: "h", port: 2222, fingerprint: "SHA256:yeni", replace: true }]);
  });

  it.each([
    ["hostKeyUnknown", false],
    ["hostKeyUnknown", null],
    ["hostKeyChanged", false],
    ["hostKeyChanged", null],
  ] as const)("%s reddedilince (%s) bağlanılmaz, anahtar kaydedilmez", async (status, value) => {
    script([{ status, previousFingerprint: "SHA256:eski", ...hostKey } as ConnectResult]);
    const p = a.connectSsh(base(), "Sunucu");
    await reply({ type: status }, value);
    expect(await p).toBeNull();
    expect(a.io.of("ssh_trust_host_key")).toEqual([]);
    expect(reqs()).toHaveLength(1);
  });

  it("anahtar kaydedilemezse bildirilir", async () => {
    script([{ status: "hostKeyUnknown", ...hostKey }]);
    a.io.handlers.ssh_trust_host_key = () => Promise.reject("kasa kilitli");
    const p = a.connectSsh(base(), "Sunucu");
    await reply({ type: "hostKeyUnknown" }, true);
    expect(await p).toBeNull();
    expect(a.toasts.at(-1)).toMatchObject({ kind: "error", message: "Sunucu: kasa kilitli" });
  });
});

describe("needSecret / authFailed", () => {
  it("parola sorulur; kaydet seçilirse saveSecret gönderilir ve profiller yenilenir", async () => {
    script([{ status: "needSecret", kind: "password", hop: "target" }, connected]);
    const p = a.connectSsh(base(), "Sunucu");
    await reply({ type: "secret", kind: "password", hop: "target", target: "Sunucu", error: null, canSave: true }, { secret: "pw", save: true });
    expect(await p).toBe("c1");
    expect(reqs()[1]).toEqual(base({ secret: "pw", saveSecret: true }));
    await settle();
    expect(a.io.of("profiles_list")).toHaveLength(1);
  });

  it("kaydetme kapalıysa profiller yenilenmez", async () => {
    script([{ status: "needSecret", kind: "password", hop: "target" }, connected]);
    const p = a.connectSsh(base(), "Sunucu");
    await reply({ type: "secret" }, { secret: "pw", save: false });
    await p;
    expect(reqs()[1]).toEqual(base({ secret: "pw", saveSecret: false }));
    await settle();
    expect(a.io.of("profiles_list")).toEqual([]);
  });

  it("hızlı bağlantıda (profil yok) kaydetme önerilmez", async () => {
    script([{ status: "needSecret", kind: "password", hop: "target" }]);
    const p = a.connectSsh(base({ profileId: null }), "u@h");
    await reply({ type: "secret", canSave: false }, null);
    expect(await p).toBeNull();
  });

  it("anahtar parolası (passphrase) türü sunucudan gelir", async () => {
    script([{ status: "needSecret", kind: "passphrase", hop: "target" }]);
    const p = a.connectSsh(base(), "Sunucu");
    await reply({ type: "secret", kind: "passphrase" }, null);
    expect(await p).toBeNull();
  });

  it("yanlış parola: hata metniyle yeniden sorulur, yeni parolayla denenir", async () => {
    script([
      { status: "needSecret", kind: "password", hop: "target" },
      { status: "authFailed", message: "Parola yanlış", hop: "target" },
      connected,
    ]);
    const p = a.connectSsh(base(), "Sunucu");
    await reply({ type: "secret", error: null }, { secret: "a", save: true });
    await reply({ type: "secret", kind: "password", error: "Parola yanlış" }, { secret: "b", save: false });
    expect(await p).toBe("c1");
    expect(reqs().map((r) => [r.secret, r.saveSecret])).toEqual([[null, false], ["a", true], ["b", false]]);
  });

  it("anahtar ile ret: passphrase sorulur", async () => {
    script([{ status: "authFailed", message: "Anahtar reddedildi", hop: "target" }]);
    const p = a.connectSsh(base({ auth: "key", keyPath: "/k" }), "Sunucu");
    await reply({ type: "secret", kind: "passphrase", error: "Anahtar reddedildi" }, null);
    expect(await p).toBeNull();
  });

  it("agent ile ret: sorulacak parola yok, bildirilir", async () => {
    script([{ status: "authFailed", message: "Agent anahtarı yok", hop: "target" }]);
    expect(await a.connectSsh(base({ auth: "agent" }), "Sunucu")).toBeNull();
    expect(a.prompt.current).toBeNull();
    expect(a.toasts.at(-1)).toMatchObject({ kind: "error", message: "Sunucu: Agent anahtarı yok" });
  });

  it("parola diyaloğu iptal edilince null", async () => {
    script([{ status: "authFailed", message: "x", hop: "target" }]);
    const p = a.connectSsh(base(), "Sunucu");
    await reply({ type: "secret" }, null);
    expect(await p).toBeNull();
    expect(reqs()).toHaveLength(1);
  });
});

describe("needInteractive (2FA)", () => {
  const ask = (pendingId: string, hop: "jump" | "target" = "target"): ConnectResult => ({
    status: "needInteractive",
    pendingId,
    hop,
    name: "Doğrulama",
    instructions: "Kodu girin",
    prompts: [{ text: "Code:", echo: false }],
  });

  it("çok turlu: her yanıt ssh_auth_respond ile gider, yeni ssh_connect açılmaz", async () => {
    script([ask("pd1")], [ask("pd2"), connected]);
    const p = a.connectSsh(base(), "Sunucu");
    await reply(
      { type: "interactive", hop: "target", target: "Sunucu", name: "Doğrulama", instructions: "Kodu girin", prompts: [{ text: "Code:", echo: false }] },
      ["123456"],
    );
    await reply({ type: "interactive" }, ["parola"]);
    expect(await p).toBe("c1");
    expect(a.io.of("ssh_auth_respond")).toEqual([
      { pendingId: "pd1", responses: ["123456"] },
      { pendingId: "pd2", responses: ["parola"] },
    ]);
    expect(reqs()).toHaveLength(1);
  });

  it("iptal: ssh_auth_cancel gönderilir", async () => {
    script([ask("pd1")]);
    const p = a.connectSsh(base(), "Sunucu");
    await reply({ type: "interactive" }, null);
    expect(await p).toBeNull();
    await settle();
    expect(a.io.of("ssh_auth_cancel")).toEqual([{ pendingId: "pd1" }]);
  });

  it("kapanan sekmeye geç gelen doğrulama isteğini iptal eder", async () => {
    const opening = deferred<ConnectResult>();
    a.io.handlers.ssh_connect = () => opening.promise;
    a.quickConnect("u@h");
    await settle();
    const tab = a.app.tabs.at(-1)!;
    a.closeTab(tab.id);

    opening.resolve(ask("pd1"));
    await settle();

    expect(a.prompt.current).toBeNull();
    expect(a.io.of("ssh_auth_cancel")).toEqual([{ pendingId: "pd1" }]);
  });

  it("iptal isteği hata verse de sessiz geçer", async () => {
    script([ask("pd1")]);
    a.io.handlers.ssh_auth_cancel = () => Promise.reject("süresi doldu");
    const p = a.connectSsh(base(), "Sunucu");
    await reply({ type: "interactive" }, null);
    const n = a.toasts.length;
    expect(await p).toBeNull();
    await settle();
    expect(a.toasts.length).toBe(n);
  });

  it("2FA sonrası ret: anahtarlı girişte parola sorulmaz", async () => {
    script([ask("pd1")], [{ status: "authFailed", message: "Kod yanlış", hop: "target" }]);
    const p = a.connectSsh(base({ auth: "key", keyPath: "/k" }), "Sunucu");
    await reply({ type: "interactive" }, ["000000"]);
    expect(await p).toBeNull();
    expect(a.toasts.at(-1)).toMatchObject({ kind: "error", message: "Sunucu: Kod yanlış" });
  });

  it("2FA sonrası ret: parolalı girişte parola hata metniyle sorulur", async () => {
    script([ask("pd1"), connected], [{ status: "authFailed", message: "Kod yanlış", hop: "target" }]);
    const p = a.connectSsh(base(), "Sunucu");
    await reply({ type: "interactive" }, ["000000"]);
    await reply({ type: "secret", kind: "password", error: "Kod yanlış" }, { secret: "pw", save: false });
    expect(await p).toBe("c1");
    expect(reqs()[1].secret).toBe("pw");
  });

  it("yanıt gönderilemezse bildirilir", async () => {
    script([ask("pd1")], [new Error("oturum bulunamadı")]);
    const p = a.connectSsh(base(), "Sunucu");
    await reply({ type: "interactive" }, ["1"]);
    expect(await p).toBeNull();
    expect(a.toasts.at(-1)).toMatchObject({ message: "Sunucu: oturum bulunamadı" });
  });

  it("atlama sunucusunun 2FA'sı atlama etiketiyle sorulur", async () => {
    a.app.profiles = [jump];
    script([ask("pd1", "jump")], [connected]);
    const p = a.connectSsh(base({ jumpProfileId: "j" }), "Sunucu");
    await reply({ type: "interactive", hop: "jump", target: "ju@jh" }, ["1"]);
    expect(await p).toBe("c1");
  });
});

describe("atlama sunucusu", () => {
  it("önce atlama, sonra hedef sorulur; atlama parolası her denemede yeniden gönderilir", async () => {
    a.app.profiles = [jump];
    script([
      { status: "needSecret", kind: "passphrase", hop: "jump" },
      { status: "needSecret", kind: "password", hop: "target" },
      connected,
    ]);
    const p = a.connectSsh(base({ jumpProfileId: "j" }), "Sunucu");
    // sözleşmede atlama parolasını kaydetme alanı yok: save yok sayılır
    await reply({ type: "secret", kind: "passphrase", hop: "jump", target: "ju@jh", canSave: false }, { secret: "jp", save: true });
    await reply({ type: "secret", kind: "password", hop: "target", target: "Sunucu", canSave: true }, { secret: "tp", save: false });
    expect(await p).toBe("c1");
    expect(reqs().map((r) => [r.jumpSecret, r.secret, r.saveSecret])).toEqual([
      [null, null, false],
      ["jp", null, false],
      ["jp", "tp", false],
    ]);
    await settle();
    expect(a.io.of("profiles_list")).toEqual([]);
  });

  it("atlama sunucusu ret türü atlama profilinin kimlik yönteminden gelir", async () => {
    a.app.profiles = [jump];
    script([{ status: "authFailed", message: "Anahtar reddedildi", hop: "jump" }]);
    const p = a.connectSsh(base({ jumpProfileId: "j" }), "Sunucu");
    await reply({ type: "secret", kind: "passphrase", hop: "jump", error: "Anahtar reddedildi" }, null);
    expect(await p).toBeNull();
  });

  it("agent kullanan atlama sunucusunda ret bildirilir", async () => {
    a.app.profiles = [{ ...jump, auth: "agent" }];
    script([{ status: "authFailed", message: "Agent yok", hop: "jump" }]);
    expect(await a.connectSsh(base({ jumpProfileId: "j", auth: "agent" }), "Sunucu")).toBeNull();
    expect(a.toasts.at(-1)?.message).toBe("ju@jh: Agent yok");
  });

  it("atlama profili silinmişse genel etiket ve parola türü kullanılır", async () => {
    script([{ status: "needSecret", kind: "password", hop: "jump" }]);
    const p = a.connectSsh(base({ jumpProfileId: "silinmis" }), "Sunucu");
    await reply({ type: "secret", kind: "password", hop: "jump", target: "atlama sunucusu" }, null);
    expect(await p).toBeNull();
  });
});

describe("hatalar ve diyalog yanıtı", () => {
  it("ssh_connect hatası hedef adıyla bildirilir", async () => {
    script([new Error("Bağlantı reddedildi")]);
    expect(await a.connectSsh(base(), "Sunucu")).toBeNull();
    expect(a.toasts.at(-1)).toMatchObject({ kind: "error", message: "Sunucu: Bağlantı reddedildi" });
  });

  it("answer yalnızca hâlâ açık diyaloğu yanıtlar (geç gelen close yenisini iptal etmez)", async () => {
    script([
      { status: "needSecret", kind: "password", hop: "target" },
      { status: "authFailed", message: "yanlış", hop: "target" },
      connected,
    ]);
    const p = a.connectSsh(base(), "Sunucu");
    await settle();
    const first = a.prompt.current!;
    a.answer(first, { secret: "a", save: false });
    await settle();
    const second = a.prompt.current!;
    expect(second).not.toBe(first);
    a.answer(first, null); // eski diyaloğun close olayı
    expect(a.prompt.current).toBe(second);
    a.answer(second, { secret: "b", save: false });
    expect(await p).toBe("c1");
    expect(a.prompt.current).toBeNull();
  });

  it("eşzamanlı SSH istemleri FIFO kuyruğuna alınır; ilki yanıtlanınca ikincisi gösterilir", async () => {
    let n = 0;
    a.io.handlers.ssh_connect = (args) => {
      const req = args.req as { secret: string | null; host: string };
      if (!req.secret) return { status: "needSecret", kind: "password", hop: "target" };
      return { status: "connected", connId: `c${++n}-${req.host}` };
    };
    const p1 = a.connectSsh(base({ host: "h1" }), "Sunucu 1");
    const p2 = a.connectSsh(base({ host: "h2" }), "Sunucu 2");
    await settle();
    expect(a.prompt.current).toMatchObject({ type: "secret", target: "Sunucu 1" });
    a.answer(a.prompt.current!, { secret: "pw1", save: false });
    await settle();
    expect(await p1).toBe("c1-h1");
    expect(a.prompt.current).toMatchObject({ type: "secret", target: "Sunucu 2" });
    a.answer(a.prompt.current!, { secret: "pw2", save: false });
    expect(await p2).toBe("c2-h2");
    expect(a.prompt.current).toBeNull();
  });
});
