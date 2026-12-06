import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import { ipc, settle, stubMatchMedia } from "./test-utils";
import type { ExternalEditEvent } from "./api";

type Mod = typeof import("./externalEdits.svelte");
let m: Mod;
let toasts: typeof import("./toast.svelte").toasts;
let settings: typeof import("./settings.svelte").settings;
let io: ReturnType<typeof ipc>;

beforeEach(async () => {
  localStorage.clear();
  vi.resetModules();
  stubMatchMedia();
  io = ipc();
  io.handlers.external_edit_open = () => "e1";
  m = await import("./externalEdits.svelte");
  ({ toasts } = await import("./toast.svelte"));
  ({ settings } = await import("./settings.svelte"));
  await (await import("./i18n.svelte")).ready;
});
afterEach(() => {
  clearMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const ev = (e: Partial<ExternalEditEvent>) =>
  io.emit("external-edit", { editId: "e1", connId: "c1", remotePath: "/etc/nginx/nginx.conf", status: "opened", message: null, ...e });

describe("yeniden bağlanma", () => {
  it("çevrimdışı inceleme yeni bağlantıya taşınınca tekrar etkin olur", async () => {
    await m.openExternal("c1", "/etc/nginx/nginx.conf", true);
    await ev({ status: "offline" });
    expect(m.externalEdits[0]).toMatchObject({ connId: "c1", offline: true, review: true });
    await ev({ connId: "c2", status: "draft" });
    expect(m.externalEdits[0].connId).toBe("c2");
    expect(m.externalEdits[0].offline).toBeUndefined();
  });
});

describe("açma", () => {
  it("editör ayarı boşsa null (sistem varsayılanı) gönderilir ve kayıt eklenir", async () => {
    await m.openExternal("c1", "/etc/nginx/nginx.conf");
    expect(io.of("external_edit_open")).toEqual([{ connId: "c1", remotePath: "/etc/nginx/nginx.conf", editor: null }]);
    expect(m.externalEdits).toEqual([
      { editId: "e1", connId: "c1", remotePath: "/etc/nginx/nginx.conf", name: "nginx.conf", status: "opened", message: null, savedAt: null },
    ]);
  });

  it("ayarlı editör komutu gönderilir", async () => {
    settings.externalEditor = "code --wait";
    await m.openExternal("c1", "/a");
    expect(io.of("external_edit_open")[0].editor).toBe("code --wait");
  });

  it("ad: son yol parçası; kök veya / ile biten yolda yolun kendisi", async () => {
    let n = 0;
    io.handlers.external_edit_open = () => `e${++n}`;
    await m.openExternal("c1", "dosya");
    await m.openExternal("c1", "/");
    expect(m.externalEdits.map((x) => x.name)).toEqual(["dosya", "/"]);
  });

  it("olay invoke dönmeden gelirse kayıt çiftlenmez", async () => {
    io.handlers.external_edit_open = async () => {
      await ev({ status: "opened" });
      return "e1";
    };
    await m.openExternal("c1", "/etc/nginx/nginx.conf");
    expect(m.externalEdits).toHaveLength(1);
  });

  it("closed olayı invoke dönmeden gelirse hayalet kayıt eklenmez", async () => {
    io.handlers.external_edit_open = async () => {
      await ev({ status: "opened" });
      await ev({ status: "closed" });
      return "e1";
    };
    await m.openExternal("c1", "/etc/nginx/nginx.conf");
    expect(m.externalEdits).toEqual([]);
  });

  it("açma hatası bildirilir, liste değişmez", async () => {
    io.handlers.external_edit_open = () => Promise.reject("editör bulunamadı");
    await m.openExternal("c1", "/a");
    expect(m.externalEdits).toEqual([]);
    expect(toasts.at(-1)).toMatchObject({ kind: "error", message: "Harici editörde açılamadı: editör bulunamadı" });
  });
});

describe("olaylar", () => {
  beforeEach(async () => {
    await m.openExternal("c1", "/etc/nginx/nginx.conf");
  });

  it("uploading → uploaded: durum, kayıt zamanı ve başarı bildirimi (2 sn)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    await ev({ status: "uploading" });
    expect(m.externalEdits[0]).toMatchObject({ status: "uploading", savedAt: null });
    await ev({ status: "uploaded" });
    expect(m.externalEdits[0]).toMatchObject({ status: "uploaded", savedAt: 1_000_000 });
    const t = toasts.at(-1)!;
    expect(t).toMatchObject({ kind: "success", message: "nginx.conf sunucuya yüklendi" });
    vi.advanceTimersByTime(2000);
    expect(toasts).not.toContainEqual(t);
  });

  it("error: mesajlı ve mesajsız bildirim; son başarılı kayıt zamanı korunur", async () => {
    await ev({ status: "uploaded" });
    const saved = m.externalEdits[0].savedAt;
    await ev({ status: "error", message: "izin yok" });
    expect(m.externalEdits[0]).toMatchObject({ status: "error", message: "izin yok", savedAt: saved });
    expect(toasts.at(-1)).toMatchObject({ kind: "error", message: "nginx.conf: izin yok" });
    await ev({ status: "error", message: null });
    expect(toasts.at(-1)).toMatchObject({ kind: "error", message: "nginx.conf: harici düzenleme hatası" });
    await ev({ status: "uploading" });
    expect(m.externalEdits[0].message).toBeNull();
  });

  it("closed kaydı listeden çıkarır; bilinmeyen kimlikte etkisiz", async () => {
    await ev({ editId: "yok", status: "closed" });
    expect(m.externalEdits).toHaveLength(1);
    await ev({ status: "closed" });
    expect(m.externalEdits).toEqual([]);
  });

  it("listede olmayan düzenlemenin olayı kayıt ekler", async () => {
    await ev({ editId: "e2", remotePath: "/x/y.sh", status: "uploading" });
    expect(m.externalEdits[1]).toMatchObject({ editId: "e2", name: "y.sh", status: "uploading", savedAt: null });
  });
});

describe("durdurma", () => {
  it("external_edit_stop sonrası listeden çıkar", async () => {
    await m.openExternal("c1", "/a");
    await m.stopExternal("e1");
    expect(io.of("external_edit_stop")).toEqual([{ editId: "e1" }]);
    expect(m.externalEdits).toEqual([]);
  });

  it("hata bildirilir, kayıt kalır", async () => {
    await m.openExternal("c1", "/a");
    io.handlers.external_edit_stop = () => Promise.reject("zaten kapalı");
    await m.stopExternal("e1");
    expect(m.externalEdits).toHaveLength(1);
    expect(toasts.at(-1)).toMatchObject({ kind: "error", message: "Durdurulamadı: zaten kapalı" });
  });
});

describe("dinleyici", () => {
  it("dinleyici kurulamazsa açma bildirilir ve sonraki açmada yeniden denenir", async () => {
    vi.resetModules();
    io = ipc();
    io.handlers.external_edit_open = () => "e1";
    let fail = true;
    // dinleme kaydı olay eklentisinden geçer: ilk denemeyi düşür
    const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: (...a: unknown[]) => Promise<unknown> } })
      .__TAURI_INTERNALS__;
    const real = internals.invoke;
    internals.invoke = (cmd, ...rest) => {
      if (cmd === "plugin:event|listen" && fail) {
        fail = false;
        return Promise.reject("dinlenemedi");
      }
      return real(cmd, ...rest);
    };
    const fresh = await import("./externalEdits.svelte");
    const t = await import("./toast.svelte");
    await (await import("./i18n.svelte")).ready;
    await fresh.openExternal("c1", "/a");
    expect(io.of("external_edit_open")).toEqual([]);
    expect(t.toasts.at(-1)).toMatchObject({ message: "Harici editörde açılamadı: dinlenemedi" });
    await fresh.openExternal("c1", "/a");
    expect(fresh.externalEdits).toHaveLength(1);
    await settle();
    await io.emit("external-edit", { editId: "e1", connId: "c1", remotePath: "/a", status: "closed", message: null });
    expect(fresh.externalEdits).toEqual([]);
  });
});
