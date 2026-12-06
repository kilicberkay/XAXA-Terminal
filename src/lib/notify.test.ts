// notify.ts: izin isteği tekilleştirme ve reddin kalıcı önbelleklenmemesi
import { beforeEach, describe, expect, it, vi } from "vitest";
import { settle, stubMatchMedia } from "./test-utils";

const n = vi.hoisted(() => ({ granted: vi.fn(), request: vi.fn(), send: vi.fn() }));
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: n.granted,
  requestPermission: n.request,
  sendNotification: n.send,
}));

let m: typeof import("./notify");

beforeEach(async () => {
  vi.resetModules();
  localStorage.clear();
  stubMatchMedia();
  n.granted.mockReset().mockResolvedValue(false);
  n.request.mockReset().mockResolvedValue("denied");
  n.send.mockReset();
  m = await import("./notify");
  const { app } = await import("./app.svelte");
  const { settings } = await import("./settings.svelte");
  app.vault = "unlocked";
  settings.notifyTransfer = true;
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
});

describe("bildirim izni", () => {
  it("eşzamanlı bildirimler izni bir kez ister; ret sonradan verilen izni engellemez", async () => {
    m.notifyTransfer("a", "b");
    m.notifyTransfer("c", "d");
    await settle();
    expect(n.request).toHaveBeenCalledOnce();
    expect(n.send).not.toHaveBeenCalled();
    // Kullanıcı OS ayarından izin verdi
    n.granted.mockResolvedValue(true);
    m.notifyTransfer("e", "f");
    await settle();
    expect(n.request).toHaveBeenCalledOnce();
    expect(n.send).toHaveBeenCalledWith({ title: "e", body: "f" });
  });
});

describe("bildirim filtreleri", () => {
  it("kasa kilitliyken bildirim gönderilmez, izin de sorulmaz", async () => {
    const { app } = await import("./app.svelte");
    app.vault = "locked";
    m.notifyTransfer("a", "b");
    await settle();
    expect(n.granted).not.toHaveBeenCalled();
    expect(n.send).not.toHaveBeenCalled();
  });

  it("pencere odaklı ve görünürken bildirim gönderilmez", async () => {
    n.granted.mockResolvedValue(true);
    vi.mocked(document.hasFocus).mockReturnValue(true);
    m.notifyTransfer("a", "b");
    await settle();
    expect(n.send).not.toHaveBeenCalled();
  });

  it("ayar kapalıyken gönderilmez", async () => {
    n.granted.mockResolvedValue(true);
    const { settings } = await import("./settings.svelte");
    settings.notifyTransfer = false;
    settings.notifyDisconnect = false;
    settings.notifyBell = false;
    m.notifyTransfer("a", "b");
    m.notifyDisconnect("a", "b");
    m.notifyBell("t1", "a", "b");
    await settle();
    expect(n.send).not.toHaveBeenCalled();
  });

  it("zil sekme başına 5 sn'de bir bildirilir; sekmeler birbirini engellemez", async () => {
    n.granted.mockResolvedValue(true);
    const { settings } = await import("./settings.svelte");
    settings.notifyBell = true;
    const now = vi.spyOn(Date, "now").mockReturnValue(100_000);
    m.notifyBell("t1", "1", "");
    m.notifyBell("t1", "2", "");
    m.notifyBell("t2", "3", "");
    now.mockReturnValue(104_999);
    m.notifyBell("t1", "4", "");
    now.mockReturnValue(105_000);
    m.notifyBell("t1", "5", "");
    await settle();
    expect(n.send.mock.calls.map((c) => c[0].title)).toEqual(["1", "3", "5"]);
    now.mockRestore();
  });

  it("izin denetimi hata verirse sessizce gönderilmez", async () => {
    n.granted.mockRejectedValue(new Error("x"));
    m.notifyTransfer("a", "b");
    await settle();
    expect(n.send).not.toHaveBeenCalled();
  });
});
