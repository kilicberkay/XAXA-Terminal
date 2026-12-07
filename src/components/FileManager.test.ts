import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { SvelteMap } from "svelte/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileEntry } from "../lib/api";
import { settings } from "../lib/settings.svelte";
import { toasts } from "../lib/toast.svelte";
import { transferLog, transfers } from "../lib/transfers.svelte";
import FileManager, { decide, uniqueName } from "./FileManager.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi, type Handler } from "./test-utils";

// settings.svelte.ts yüklenirken matchMedia ister; jsdom'da yok. vi.hoisted içe aktarmalardan önce çalışır.
vi.hoisted(() => {
  window.matchMedia ??= (media: string) =>
    ({ matches: false, media, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
});

const dialogOpen = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: dialogOpen }));

type DragDropCb = (ev: { payload: { type: string; paths: string[]; position: { toLogical: (dpr: number) => { x: number; y: number } } } }) => void;
const osDrop = vi.hoisted(() => ({ tauri: false, cb: null as DragDropCb | null }));
vi.mock("@tauri-apps/api/core", async (orig) => ({ ...(await orig()), isTauri: () => osDrop.tauri }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: async (cb: DragDropCb) => {
      osDrop.cb = cb;
      return () => {
        if (osDrop.cb === cb) osDrop.cb = null;
      };
    },
  }),
}));

const MIME = "application/x-xaxa-fm-";

const ent = (path: string, kind: FileEntry["kind"] = "file"): FileEntry => ({
  name: path.split(/[\\/]/).filter(Boolean).pop() ?? path,
  path,
  kind,
  size: 1,
  mtime: null,
  perms: null,
});

function lister(tree: Record<string, FileEntry[]>): Handler {
  return (a) => {
    const l = tree[String(a.path)];
    if (!l) throw "Böyle bir dosya yok";
    return structuredClone(l);
  };
}

let local: Record<string, FileEntry[]>;
let remote: Record<string, FileEntry[]>;

async function setup(props: Record<string, unknown> = {}, handlers: Record<string, Handler> = {}, localHome = "/home/me") {
  const ipc = mockApi({
    fs_home: () => localHome,
    fs_list: lister(local),
    sftp_home: () => "/srv",
    sftp_list: lister(remote),
    ...handlers,
  });
  // Getter'lar korunur: izleme testleri followPath'i tepkisel olarak değiştirir
  const r = render(FileManager, Object.defineProperties({ connId: "c1", layout: "dual" }, Object.getOwnPropertyDescriptors(props)));
  await flush();
  return { ...r, ipc };
}

const pane = (side: "Yerel" | "Uzak") => screen.getByRole("region", { name: `${side} dosyalar` });
const rowIn = (side: "Yerel" | "Uzak", name: string) =>
  within(pane(side))
    .getAllByRole("row")
    .find((r) => (r as HTMLTableRowElement).cells[0]?.querySelector("span[dir=auto]")?.textContent?.trim() === name)!;
const pathOf = (side: "Yerel" | "Uzak") => (within(pane(side)).getByRole("textbox", { name: `${side} yol` }) as HTMLInputElement).value;

async function goTo(side: "Yerel" | "Uzak", p: string) {
  const box = within(pane(side)).getByRole("textbox", { name: `${side} yol` });
  await fireEvent.input(box, { target: { value: p } });
  await fireEvent.keyDown(box, { key: "Enter" });
  await flush();
}

/** Satırı pointer ile sürükleyip karşı panele bırakır (eşiği aşan hareket + bırakma) */
async function dragTo(from: "Yerel" | "Uzak", names: string[], to: "Yerel" | "Uzak", confirm = true) {
  await fireEvent.click(rowIn(from, names[0]));
  for (const n of names.slice(1)) await fireEvent.click(rowIn(from, n), { ctrlKey: true });
  await fireEvent.pointerDown(rowIn(from, names[0]), { button: 0, clientX: 0, clientY: 0 });
  const target = pane(to);
  await fireEvent.pointerMove(target, { clientX: 40, clientY: 40 });
  await fireEvent.pointerUp(target, { clientX: 40, clientY: 40 });
  await flush();
  if (confirm && from !== to) {
    const title = from === "Yerel" ? "Yüklemeyi onayla" : "İndirmeyi onayla";
    const dlg = screen.queryByRole("dialog", { name: title });
    if (dlg) {
      const btn = from === "Yerel" ? `${names.length} öğeyi yükle` : `${names.length} öğeyi indir`;
      await fireEvent.click(within(dlg).getByRole("button", { name: btn }));
      await flush();
    }
  }
}

const xfer = (ipc: { argsOf: (c: string) => Record<string, unknown>[] }, cmd: "sftp_upload" | "sftp_download") =>
  ipc.argsOf(cmd).map(({ transferId, resume, ...rest }) => {
    expect(typeof transferId).toBe("string");
    expect(typeof resume).toBe("boolean");
    return rest;
  });

beforeEach(() => {
  local = {
    "/home/me": [ent("/home/me/a.txt"), ent("/home/me/c.txt"), ent("/home/me/proj", "dir")],
    "C:\\Users\\me": [ent("C:\\Users\\me\\a.txt")],
    "C:\\": [ent("C:\\Users", "dir")],
    "/dl": [],
  };
  remote = {
    "/srv": [ent("/srv/b.txt"), ent("/srv/d.txt")],
    "/": [ent("/srv", "dir")],
    "/var/log": [ent("/var/log/syslog")],
  };
  localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  dialogOpen.mockReset();
});

afterEach(() => {
  osDrop.tauri = false;
  osDrop.cb = null;
  settings.overwritePolicy = "ask";
  settings.confirmTransfer = true;
  cleanup();
  clearMocks();
  transfers.splice(0);
  transferLog.splice(0);
  toasts.splice(0);
});

describe("FileManager: çift panel", () => {
  it("yeniden bağlanınca verilen son klasörlere döner ve gezinmeyi bildirir", async () => {
    const onpath = vi.fn();
    const { ipc } = await setup({ initialPaths: { local: "/dl", remote: "/var/log" }, onpath });
    expect([pathOf("Yerel"), pathOf("Uzak")]).toEqual(["/dl", "/var/log"]);
    expect(ipc.called("sftp_home") || ipc.called("fs_home")).toBe(false);
    expect(onpath.mock.calls).toEqual(expect.arrayContaining([["local", "/dl"], ["remote", "/var/log"]]));
    await goTo("Uzak", "/srv");
    expect(onpath).toHaveBeenLastCalledWith("remote", "/srv");
  });

  it("Ctrl+F odak listede değilken de süzgeci açar: odak yoksa uzak, yerel paneldeyse yerel süzgeç; dışarıdaki alana dokunmaz", async () => {
    await setup();
    const filterOf = (side: "Yerel" | "Uzak") => within(pane(side)).getByRole("textbox", { name: "Dosya adına göre süz" });
    (document.activeElement as HTMLElement | null)?.blur();
    await fireEvent.keyDown(window, { key: "f", code: "KeyF", ctrlKey: true });
    expect(document.activeElement).toBe(filterOf("Uzak"));
    within(pane("Yerel")).getByRole("textbox", { name: "Yerel yol" }).focus();
    await fireEvent.keyDown(document.activeElement!, { key: "F", code: "KeyF", ctrlKey: true, shiftKey: true });
    expect(document.activeElement).toBe(filterOf("Yerel"));
    const outside = document.body.appendChild(document.createElement("textarea"));
    outside.focus();
    await fireEvent.keyDown(outside, { key: "f", code: "KeyF", ctrlKey: true });
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("yerel ve uzak paneli ana dizinleriyle gösterir", async () => {
    await setup();
    expect(pathOf("Yerel")).toBe("/home/me");
    expect(pathOf("Uzak")).toBe("/srv");
    expect(rowIn("Yerel", "a.txt")).toBeTruthy();
    expect(rowIn("Uzak", "b.txt")).toBeTruthy();
    expectAccessibleNames(document.body);
  });

  it("farkları işaretler ve seçilen köklere göre iki yönde gezinir", async () => {
    local["/home/me/proj"] = [ent("/home/me/proj/same.txt")];
    remote["/srv"].push(ent("/srv/proj", "dir"));
    remote["/srv/proj"] = [{ ...ent("/srv/proj/same.txt"), size: 2 }];
    await setup();
    await fireEvent.click(screen.getByRole("button", { name: "Klasörleri karşılaştır" }));
    expect(within(rowIn("Yerel", "a.txt")).getByText("Yalnız burada")).toBeTruthy();
    const sync = screen.getByRole("button", { name: "Eşzamanlı gezinme" });
    await fireEvent.click(sync);
    await goTo("Yerel", "/home/me/proj");
    expect(pathOf("Uzak")).toBe("/srv/proj");
    expect(within(rowIn("Uzak", "same.txt")).getByText("Farklı")).toBeTruthy();
    await goTo("Uzak", "/srv");
    expect(pathOf("Yerel")).toBe("/home/me");
    await goTo("Uzak", "/var/log");
    expect(sync.getAttribute("aria-pressed")).toBe("false");
  });

  it("yer imi bağlantı kapsamında saklanır ve iki klasörü de açar", async () => {
    const view = await setup({ bookmarkScope: "p1" });
    await goTo("Yerel", "/dl");
    await goTo("Uzak", "/var/log");
    await fireEvent.click(screen.getByRole("button", { name: "Yer imi ekle" }));
    view.unmount();
    await setup({ bookmarkScope: "p1" });
    await fireEvent.change(screen.getByRole("combobox", { name: "Yer imleri" }), { target: { value: "0" } });
    await fireEvent.click(screen.getByRole("button", { name: "Aç" }));
    await flush();
    expect(pathOf("Yerel")).toBe("/dl");
    expect(pathOf("Uzak")).toBe("/var/log");
  });

  it("sağ tıkla aktarımı bekletir ve kayıt kuyruk temizlense de günlükte kalır", async () => {
    const { ipc } = await setup({}, { sftp_upload: () => undefined });
    await fireEvent.contextMenu(rowIn("Yerel", "a.txt"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Kuyruğa ekle" }));
    await flush();
    expect(ipc.called("sftp_upload")).toBe(false);
    await fireEvent.click(screen.getByRole("button", { name: "a.txt aktarımını sürdür" }));
    await flush();
    expect(ipc.argsOf("sftp_upload")).toMatchObject([{ localPath: "/home/me/a.txt", resume: false }]);
    await fireEvent.click(screen.getByRole("button", { name: "Bitenleri temizle" }));
    await fireEvent.click(screen.getByRole("button", { name: "Aktarım günlüğü" }));
    expect(within(screen.getByRole("dialog", { name: "Aktarım günlüğü" })).getByText("/home/me/a.txt → /srv/a.txt")).toBeTruthy();
  });

  it.each([["b.txt", "file"], ["docs", "dir"]] as const)(
    "masaüstüne sürüklemeden önce %s indirmesinin bitmesini bekler",
    async (name, kind) => {
      remote["/srv"] = [ent(`/srv/${name}`, kind)];
      let finish!: () => void;
      const { ipc } = await setup({}, {
        sftp_drag_prepare: () => "/tmp/cache",
        sftp_download: () => new Promise<void>((resolve) => { finish = resolve; }),
        sftp_drag_start: () => undefined,
      });
      await fireEvent.contextMenu(rowIn("Uzak", name));
      await fireEvent.click(screen.getByRole("menuitem", { name: "Masaüstüne sürüklemek için hazırla" }));
      await flush();
      const [batch] = ipc.argsOf("sftp_drag_prepare");
      expect(batch).toMatchObject({ id: expect.any(String), names: [name] });
      expect(ipc.argsOf("sftp_download")).toMatchObject([{ localPath: `/tmp/cache/${name}`, remotePath: `/srv/${name}` }]);
      expect(screen.queryByRole("button", { name: "Dosyaları masaüstüne sürükle" })).toBeNull();
      finish();
      await flush();
      const drag = screen.getByRole("button", { name: "Dosyaları masaüstüne sürükle" });
      await fireEvent.pointerDown(drag, { button: 0, pointerType: "mouse" });
      await flush();
      expect(ipc.argsOf("sftp_drag_start")).toEqual([batch]);
    },
  );

  it.each([false, true])("pencere kenarına sürükleme, hazırlık bitmeden bırakıldı: %s", async (released) => {
    let finish!: () => void;
    const { ipc } = await setup({}, {
      sftp_drag_prepare: () => "/tmp/cache",
      sftp_download: () => new Promise<void>((resolve) => { finish = resolve; }),
      sftp_drag_start: () => undefined,
    });
    const file = rowIn("Uzak", "b.txt");
    const mouse = { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1 };
    await fireEvent.pointerDown(file, { ...mouse, clientX: 120, clientY: 90 });
    await fireEvent.pointerMove(document.body, { ...mouse, clientX: innerWidth - 10, clientY: 90 });
    await flush();
    const [batch] = ipc.argsOf("sftp_drag_prepare");
    expect(batch).toMatchObject({ id: expect.any(String), names: ["b.txt"] });
    expect(screen.getByText(/Fare tuşunu/)).toBeTruthy();
    expect(ipc.called("sftp_drag_start")).toBe(false);

    if (released) {
      await fireEvent.pointerUp(document.body, { ...mouse, buttons: 0 });
    }
    finish();
    await flush();
    expect(ipc.argsOf("sftp_drag_start")).toEqual(released ? [] : [batch]);
    expect(screen.getByRole("button", { name: "Dosyaları masaüstüne sürükle" })).toBeTruthy();
  });

  it("yerelden uzağa sürükle-bırak sftp_upload'ı doğru yollarla çağırır, bitince uzak liste yenilenir ve aktarım listelenir", async () => {
    const { ipc } = await setup();
    await dragTo("Yerel", ["a.txt", "c.txt"], "Uzak");
    expect(xfer(ipc, "sftp_upload")).toEqual([
      { connId: "c1", localPath: "/home/me/a.txt", remotePath: "/srv/a.txt" },
      { connId: "c1", localPath: "/home/me/c.txt", remotePath: "/srv/c.txt" },
    ]);
    expect(ipc.called("sftp_download")).toBe(false);
    // çakışma denetimi + iki yenileme
    expect(ipc.argsOf("sftp_list").map((a) => a.path)).toEqual(["/srv", "/srv", "/srv", "/srv"]);
    const list = screen.getByRole("region", { name: "Aktarımlar" });
    expect(within(list).getByText("a.txt")).toBeTruthy();
    expect(within(list).getAllByText("Tamamlandı")).toHaveLength(2);
    expectAccessibleNames(document.body);
  });

  it("uzaktan yerele sürükle-bırak sftp_download'ı doğru yollarla çağırır", async () => {
    const { ipc } = await setup();
    await dragTo("Uzak", ["b.txt"], "Yerel");
    expect(xfer(ipc, "sftp_download")).toEqual([{ connId: "c1", remotePath: "/srv/b.txt", localPath: "/home/me/b.txt" }]);
    expect(ipc.called("sftp_upload")).toBe(false);
  });

  it("aynı panele bırakmak aktarım başlatmaz", async () => {
    const { ipc } = await setup();
    await dragTo("Yerel", ["a.txt"], "Yerel");
    expect(ipc.called("sftp_upload")).toBe(false);
    expect(ipc.called("sftp_download")).toBe(false);
  });

  it("uzak kök dizine yükleme tek eğik çizgiyle birleşir", async () => {
    const { ipc } = await setup();
    await goTo("Uzak", "/");
    await dragTo("Yerel", ["a.txt"], "Uzak");
    expect(xfer(ipc, "sftp_upload")).toEqual([{ connId: "c1", localPath: "/home/me/a.txt", remotePath: "/a.txt" }]);
  });

  it("Windows yerel yolları: indirme ters eğik çizgiyle birleşir, yükleme uzak yolu POSIX kalır", async () => {
    const { ipc } = await setup({}, {}, "C:\\Users\\me");
    await dragTo("Uzak", ["b.txt"], "Yerel");
    await dragTo("Yerel", ["a.txt"], "Uzak");
    await goTo("Yerel", "C:\\");
    await dragTo("Uzak", ["d.txt"], "Yerel");
    expect(xfer(ipc, "sftp_download")).toEqual([
      { connId: "c1", remotePath: "/srv/b.txt", localPath: "C:\\Users\\me\\b.txt" },
      { connId: "c1", remotePath: "/srv/d.txt", localPath: "C:\\d.txt" },
    ]);
    expect(xfer(ipc, "sftp_upload")).toEqual([{ connId: "c1", localPath: "C:\\Users\\me\\a.txt", remotePath: "/srv/a.txt" }]);
  });

  it("orta düğmeler onay penceresi açar ve onaylanınca seçimi yükler/indirir", async () => {
    const { ipc } = await setup();
    await fireEvent.click(rowIn("Yerel", "a.txt"));
    await fireEvent.click(screen.getByRole("button", { name: "Yükle" }));
    const upDlg = screen.getByRole("dialog", { name: "Yüklemeyi onayla" });
    expect(within(upDlg).getByText("1 öğe yerel klasörden uzak klasöre yüklenecek.")).toBeTruthy();
    expect(within(upDlg).getByText("/home/me")).toBeTruthy();
    expect(within(upDlg).getByText("/srv")).toBeTruthy();
    expect(within(upDlg).getByText("a.txt")).toBeTruthy();
    expectAccessibleNames(document.body);
    await fireEvent.click(within(upDlg).getByRole("button", { name: "1 öğeyi yükle" }));

    await fireEvent.click(rowIn("Uzak", "b.txt"));
    await fireEvent.click(screen.getByRole("button", { name: "İndir" }));
    const dlDlg = screen.getByRole("dialog", { name: "İndirmeyi onayla" });
    expect(within(dlDlg).getByText("1 öğe uzak klasörden yerel klasöre indirilecek.")).toBeTruthy();
    expect(within(dlDlg).getByText("/srv")).toBeTruthy();
    expect(within(dlDlg).getByText("/home/me")).toBeTruthy();
    expect(within(dlDlg).getByText("b.txt")).toBeTruthy();
    await fireEvent.click(within(dlDlg).getByRole("button", { name: "1 öğeyi indir" }));
    await flush();
    expect(xfer(ipc, "sftp_upload")).toEqual([{ connId: "c1", localPath: "/home/me/a.txt", remotePath: "/srv/a.txt" }]);
    expect(xfer(ipc, "sftp_download")).toEqual([{ connId: "c1", remotePath: "/srv/b.txt", localPath: "/home/me/b.txt" }]);
  });

  it("orta düğme onay penceresinde vazgeçilince aktarım başlamaz", async () => {
    const { ipc } = await setup();
    await fireEvent.click(rowIn("Yerel", "a.txt"));
    await fireEvent.click(screen.getByRole("button", { name: "Yükle" }));
    const dlg = screen.getByRole("dialog", { name: "Yüklemeyi onayla" });
    await fireEvent.click(within(dlg).getByRole("button", { name: "Vazgeç" }));
    await flush();
    expect(screen.queryByRole("dialog", { name: "Yüklemeyi onayla" })).toBeNull();
    expect(ipc.called("sftp_upload")).toBe(false);
  });

  it("paneller arası sürükle-bırak onay penceresi açar ve vazgeçilince aktarmaz", async () => {
    const { ipc } = await setup();
    await dragTo("Yerel", ["a.txt"], "Uzak", false);
    const dlg = screen.getByRole("dialog", { name: "Yüklemeyi onayla" });
    expect(within(dlg).getByText("1 öğe yerel klasörden uzak klasöre yüklenecek.")).toBeTruthy();
    await fireEvent.click(within(dlg).getByRole("button", { name: "Vazgeç" }));
    await flush();
    expect(ipc.called("sftp_upload")).toBe(false);
  });

  it("'Bir daha sorma' işaretlenip onaylanınca sonraki aktarımlarda modal açılmaz", async () => {
    const { ipc } = await setup();
    await fireEvent.click(rowIn("Yerel", "a.txt"));
    await fireEvent.click(screen.getByRole("button", { name: "Yükle" }));
    const dlg = screen.getByRole("dialog", { name: "Yüklemeyi onayla" });
    await fireEvent.click(within(dlg).getByRole("checkbox", { name: "Bir daha sorma" }));
    await fireEvent.click(within(dlg).getByRole("button", { name: "1 öğeyi yükle" }));
    await flush();
    expect(settings.confirmTransfer).toBe(false);
    expect(xfer(ipc, "sftp_upload")).toEqual([{ connId: "c1", localPath: "/home/me/a.txt", remotePath: "/srv/a.txt" }]);

    await fireEvent.click(rowIn("Uzak", "b.txt"));
    await fireEvent.click(screen.getByRole("button", { name: "İndir" }));
    await flush();
    expect(screen.queryByRole("dialog", { name: "İndirmeyi onayla" })).toBeNull();
    expect(xfer(ipc, "sftp_download")).toEqual([{ connId: "c1", remotePath: "/srv/b.txt", localPath: "/home/me/b.txt" }]);
  });

  it("işletim sisteminden uzak panele bırakma onay penceresi açar ve onaylanınca yükler", async () => {
    osDrop.tauri = true;
    local["/home/me/Desktop"] = [ent("/home/me/Desktop/not.txt")];
    const { ipc } = await setup();
    const box = pane("Uzak").parentElement!;
    vi.spyOn(box, "getBoundingClientRect").mockReturnValue({ left: 100, right: 400, top: 0, bottom: 300 } as DOMRect);
    osDrop.cb?.({
      payload: { type: "drop", paths: ["/home/me/Desktop/not.txt"], position: { toLogical: () => ({ x: 200, y: 100 }) } },
    });
    await flush();
    const dlg = screen.getByRole("dialog", { name: "Yüklemeyi onayla" });
    expect(within(dlg).getByText("/home/me/Desktop")).toBeTruthy();
    expect(within(dlg).getByText("/srv")).toBeTruthy();
    expect(within(dlg).getByText("not.txt")).toBeTruthy();
    await fireEvent.click(within(dlg).getByRole("button", { name: "1 öğeyi yükle" }));
    await flush();
    expect(xfer(ipc, "sftp_upload")).toEqual([{ connId: "c1", localPath: "/home/me/Desktop/not.txt", remotePath: "/srv/not.txt" }]);
  });

  it("işletim sisteminden farklı klasörlerden bırakmada kaynak olarak 'Yerel sistem' gösterir", async () => {
    osDrop.tauri = true;
    const { ipc } = await setup();
    const box = pane("Uzak").parentElement!;
    vi.spyOn(box, "getBoundingClientRect").mockReturnValue({ left: 100, right: 400, top: 0, bottom: 300 } as DOMRect);
    osDrop.cb?.({
      payload: { type: "drop", paths: ["/home/me/a.txt", "/dl/x.txt"], position: { toLogical: () => ({ x: 200, y: 100 }) } },
    });
    await flush();
    const dlg = screen.getByRole("dialog", { name: "Yüklemeyi onayla" });
    expect(within(dlg).getByText("Yerel sistem")).toBeTruthy();
    await fireEvent.click(within(dlg).getByRole("button", { name: "Vazgeç" }));
    await flush();
    expect(ipc.called("sftp_upload")).toBe(false);
  });

  it("'Bir daha sorma' işaretlenip onaylanınca sonraki aktarımlarda modal açılmaz", async () => {
    const { ipc } = await setup();
    await fireEvent.click(rowIn("Yerel", "a.txt"));
    await fireEvent.click(screen.getByRole("button", { name: "Yükle" }));
    const dlg = screen.getByRole("dialog", { name: "Yüklemeyi onayla" });
    await fireEvent.click(within(dlg).getByRole("checkbox", { name: "Bir daha sorma" }));
    await fireEvent.click(within(dlg).getByRole("button", { name: "1 öğeyi yükle" }));
    await flush();
    expect(settings.confirmTransfer).toBe(false);
    expect(xfer(ipc, "sftp_upload")).toEqual([{ connId: "c1", localPath: "/home/me/a.txt", remotePath: "/srv/a.txt" }]);

    await fireEvent.click(rowIn("Uzak", "b.txt"));
    await fireEvent.click(screen.getByRole("button", { name: "İndir" }));
    await flush();
    expect(screen.queryByRole("dialog", { name: "İndirmeyi onayla" })).toBeNull();
    expect(xfer(ipc, "sftp_download")).toEqual([{ connId: "c1", remotePath: "/srv/b.txt", localPath: "/home/me/b.txt" }]);
  });

  it("seçim yokken düğmeler hiçbir şey yapmaz", async () => {
    const { ipc } = await setup();
    await fireEvent.click(screen.getByRole("button", { name: "Yükle" }));
    await flush();
    expect(ipc.argsOf("sftp_list")).toHaveLength(1);
    expect(ipc.called("sftp_upload")).toBe(false);
  });

  it("sunucudan gelen güvensiz ad yerel yola eklenmez", async () => {
    remote["/srv"].push({ ...ent("/srv/x"), name: "x\\..\\..\\evil" });
    const { ipc } = await setup();
    await dragTo("Uzak", ["x\\..\\..\\evil", "b.txt"], "Yerel");
    expect(toasts.map((t) => t.message)).toEqual(["Geçersiz ad atlandı: x\\..\\..\\evil"]);
    expect(xfer(ipc, "sftp_download")).toEqual([{ connId: "c1", remotePath: "/srv/b.txt", localPath: "/home/me/b.txt" }]);
  });

  it("yerel panel sürücü listesindeyken (hedef klasör yok) indirme başlamaz", async () => {
    local[""] = [{ ...ent("C:\\", "dir"), name: "C:\\" }];
    const { ipc } = await setup({}, {}, "C:\\");
    await fireEvent.click(within(pane("Yerel")).getByRole("button", { name: "Yukarı" }));
    await flush();
    expect(pathOf("Yerel")).toBe("");
    await dragTo("Uzak", ["b.txt"], "Yerel");
    expect(toasts.map((t) => t.message)).toEqual(["Hedef klasör seçilmedi."]);
    expect(ipc.called("sftp_download")).toBe(false);
    expect(ipc.argsOf("fs_list").map((a) => a.path)).toEqual(["C:\\", ""]);
  });

  it("hedef klasör listelenemezse aktarım başlamaz ve hata bildirilir", async () => {
    const { ipc } = await setup();
    delete local["/home/me"];
    await dragTo("Uzak", ["b.txt"], "Yerel");
    expect(ipc.called("sftp_download")).toBe(false);
    expect(toasts.map((t) => t.message)).toEqual(["/home/me: Böyle bir dosya yok"]);
  });
});

describe("FileManager: üzerine yazma sorusu", () => {
  beforeEach(() => {
    remote["/srv"].push(ent("/srv/a.txt"), ent("/srv/c.txt"));
  });
  const ow = () => screen.getByRole("dialog", { name: "Dosya zaten var" });

  it("çakışmada sorar; Atla aktarmaz, Üzerine yaz aktarır", async () => {
    const { ipc } = await setup();
    await dragTo("Yerel", ["a.txt"], "Uzak");
    expect(ow().textContent).toContain("a.txt hedef klasörde zaten var.");
    expectAccessibleNames(document.body);
    await fireEvent.click(screen.getByRole("button", { name: "Atla" }));
    await flush();
    expect(ipc.called("sftp_upload")).toBe(false);
    expect(screen.queryByRole("dialog", { name: "Dosya zaten var" })).toBeNull();

    await dragTo("Yerel", ["a.txt"], "Uzak");
    await fireEvent.click(screen.getByRole("button", { name: "Üzerine yaz" }));
    await flush();
    expect(xfer(ipc, "sftp_upload")).toEqual([{ connId: "c1", localPath: "/home/me/a.txt", remotePath: "/srv/a.txt" }]);
  });

  it("her çakışma için ayrı sorar; 'kalan çakışmalar için de uygula' sonrakileri sormadan uygular", async () => {
    const { ipc } = await setup();
    await dragTo("Yerel", ["a.txt", "c.txt"], "Uzak");
    expect(ow().textContent).toContain("a.txt");
    await fireEvent.click(screen.getByRole("checkbox", { name: "Kalan çakışmalar için de uygula" }));
    await fireEvent.click(screen.getByRole("button", { name: "Üzerine yaz" }));
    await flush();
    expect(screen.queryByRole("dialog", { name: "Dosya zaten var" })).toBeNull();
    expect(xfer(ipc, "sftp_upload").map((a) => a.remotePath)).toEqual(["/srv/a.txt", "/srv/c.txt"]);
  });

  it("kutu işaretlenmezse ikinci çakışma da sorulur", async () => {
    const { ipc } = await setup();
    await dragTo("Yerel", ["a.txt", "c.txt"], "Uzak");
    await fireEvent.click(screen.getByRole("button", { name: "Atla" }));
    await flush();
    expect(ow().textContent).toContain("c.txt");
    await fireEvent.click(screen.getByRole("button", { name: "Üzerine yaz" }));
    await flush();
    expect(xfer(ipc, "sftp_upload").map((a) => a.remotePath)).toEqual(["/srv/c.txt"]);
  });

  it("var olan klasöre klasör: seçim içteki her dosyaya uygulanmak üzere arka uca gider", async () => {
    remote["/srv"].push(ent("/srv/proj", "dir"));
    const { ipc } = await setup();
    await dragTo("Yerel", ["proj"], "Uzak");
    expect(ow().textContent).toContain("Klasörler birleştirilir");
    await fireEvent.click(screen.getByRole("button", { name: "Atla" }));
    await flush();
    expect(xfer(ipc, "sftp_upload")).toEqual([{ connId: "c1", localPath: "/home/me/proj", remotePath: "/srv/proj", policy: "skip" }]);

    await dragTo("Yerel", ["proj"], "Uzak");
    await fireEvent.click(screen.getByRole("button", { name: "Daha yeniyse" }));
    await flush();
    expect(xfer(ipc, "sftp_upload")[1]).toEqual({ connId: "c1", localPath: "/home/me/proj", remotePath: "/srv/proj", policy: "newer" });
  });

  it("klasörde 'Yeni adla' klasörü yeni adla aktarır, dosya kuralı göndermez; dosya çakışmasında ipucu yok", async () => {
    remote["/srv"].push(ent("/srv/proj", "dir"));
    const { ipc } = await setup();
    await dragTo("Yerel", ["proj"], "Uzak");
    await fireEvent.click(screen.getByRole("button", { name: "Yeni adla" }));
    await flush();
    expect(ipc.argsOf("sftp_upload")).toMatchObject([{ remotePath: "/srv/proj (1)", policy: undefined }]);
    await dragTo("Yerel", ["a.txt"], "Uzak");
    expect(ow().textContent).not.toContain("Klasörler birleştirilir");
  });

  it("Esc ile kapatmak atlamak sayılır", async () => {
    const { ipc } = await setup();
    await dragTo("Yerel", ["a.txt"], "Uzak");
    await fireEvent.keyDown(document.body, { key: "Escape" });
    await flush();
    expect(screen.queryByRole("dialog", { name: "Dosya zaten var" })).toBeNull();
    expect(ipc.called("sftp_upload")).toBe(false);
  });
});

describe("üzerine yazma kuralları (saf mantık)", () => {
  const f = (name: string, size: number, mtime: number | null, kind: FileEntry["kind"] = "file") => ({ ...ent(`/x/${name}`, kind), size, mtime });

  it("uniqueName: uzantıdan önce sayı; klasör, uzantısız ve gizli dosya; boş ad bulunana kadar", () => {
    const taken = new Set(["a.txt", "a (1).txt", "a (2).txt"]);
    expect(uniqueName("a.txt", taken, false)).toBe("a (3).txt");
    expect(uniqueName("arşiv.tar.gz", new Set(), false)).toBe("arşiv.tar (1).gz");
    expect(uniqueName("proje.v2", new Set(), true)).toBe("proje.v2 (1)");
    expect(uniqueName("Makefile", new Set(), false)).toBe("Makefile (1)");
    expect(uniqueName(".bashrc", new Set(), false)).toBe(".bashrc (1)");
  });

  it("newer: yalnızca kaynak tarihi hedeften yeniyse yazar; tarih bilinmiyorsa atlar", () => {
    const dst = f("a", 5, 100);
    expect(decide("newer", f("a", 5, 101), dst, new Set())).toEqual({ action: "write", name: "a", resume: false });
    expect(decide("newer", f("a", 5, 100), dst, new Set())).toEqual({ action: "skip" });
    expect(decide("newer", f("a", 5, null), dst, new Set())).toEqual({ action: "skip" });
  });

  it("resume: yalnızca hedef kaynaktan küçük bir dosyaysa sürdürür, değilse atlar", () => {
    expect(decide("resume", f("a", 10, 1), f("a", 4, 1), new Set())).toEqual({ action: "write", name: "a", resume: true });
    expect(decide("resume", f("a", 10, 1), f("a", 10, 1), new Set())).toEqual({ action: "skip" });
    expect(decide("resume", f("a", 10, 1), f("a", 0, 1, "dir"), new Set())).toEqual({ action: "skip" });
    expect(decide("resume", { path: "/x/a", name: "a" }, f("a", 4, 1), new Set())).toEqual({ action: "skip" });
  });

  it("overwrite, rename, skip", () => {
    expect(decide("overwrite", f("a", 1, 1), f("a", 9, 9), new Set())).toEqual({ action: "write", name: "a", resume: false });
    expect(decide("rename", f("a.txt", 1, 1), f("a.txt", 1, 1), new Set(["a.txt"]))).toEqual({
      action: "write",
      name: "a (1).txt",
      resume: false,
    });
    expect(decide("skip", f("a", 1, 1), f("a", 1, 1), new Set())).toEqual({ action: "skip" });
  });
});

describe("FileManager: üzerine yazma kuralı ve diyalog seçenekleri", () => {
  beforeEach(() => {
    local["/home/me"] = [
      { ...ent("/home/me/a.txt"), size: 10, mtime: 200 },
      { ...ent("/home/me/c.txt"), size: 10, mtime: 50 },
    ];
    remote["/srv"].push({ ...ent("/srv/a.txt"), size: 4, mtime: 100 }, { ...ent("/srv/c.txt"), size: 10, mtime: 100 });
  });
  const uploadSel = async (names: string[]) => {
    await fireEvent.click(rowIn("Yerel", names[0]));
    for (const n of names.slice(1)) await fireEvent.click(rowIn("Yerel", n), { ctrlKey: true });
    await fireEvent.click(screen.getByRole("button", { name: "Yükle" }));
    await fireEvent.click(screen.getByRole("button", { name: `${names.length} öğeyi yükle` }));
    await flush();
  };

  it("varsayılan kural 'newer' ise sormadan yalnızca daha yeni kaynağı yükler", async () => {
    settings.overwritePolicy = "newer";
    const { ipc } = await setup();
    await uploadSel(["a.txt", "c.txt"]);
    expect(screen.queryByRole("dialog", { name: "Dosya zaten var" })).toBeNull();
    expect(xfer(ipc, "sftp_upload").map((a) => a.remotePath)).toEqual(["/srv/a.txt"]);
  });

  it("varsayılan kural 'rename': yeni adla yüklenir", async () => {
    settings.overwritePolicy = "rename";
    const { ipc } = await setup();
    await uploadSel(["a.txt"]);
    expect(xfer(ipc, "sftp_upload").map((a) => a.remotePath)).toEqual(["/srv/a (1).txt"]);
  });

  it("diyalog boyut/tarih gösterir; Sürdür yalnızca küçük hedefte etkin ve resume=true gönderir", async () => {
    const { ipc } = await setup();
    await uploadSel(["a.txt", "c.txt"]);
    const dlg = screen.getByRole("dialog", { name: "Dosya zaten var" });
    expect(within(dlg).getByText("Kaynak")).toBeTruthy();
    expect(within(dlg).getByText("Hedef")).toBeTruthy();
    expectAccessibleNames(document.body);
    await fireEvent.click(screen.getByRole("button", { name: "Sürdür" }));
    await flush();
    // c.txt: hedef aynı boyutta → Sürdür kapalı
    expect((screen.getByRole("button", { name: "Sürdür" }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.click(screen.getByRole("button", { name: "Yeni adla" }));
    await flush();
    expect(ipc.argsOf("sftp_upload").map((a) => [a.remotePath, a.resume])).toEqual([
      ["/srv/a.txt", true],
      ["/srv/c (1).txt", false],
    ]);
  });

  it("'Daha yeniyse' + tümüne uygula kalan çakışmaları sormadan değerlendirir", async () => {
    const { ipc } = await setup();
    await uploadSel(["c.txt", "a.txt"]);
    await fireEvent.click(screen.getByRole("checkbox", { name: "Kalan çakışmalar için de uygula" }));
    await fireEvent.click(screen.getByRole("button", { name: "Daha yeniyse" }));
    await flush();
    expect(screen.queryByRole("dialog", { name: "Dosya zaten var" })).toBeNull();
    expect(xfer(ipc, "sftp_upload").map((a) => a.remotePath)).toEqual(["/srv/a.txt"]);
  });
});

describe("FileManager: tek panel", () => {
  const menuAction = async (row: HTMLElement, name: string) => {
    await fireEvent.contextMenu(row);
    await fireEvent.click(screen.getByRole("menuitem", { name }));
    await flush();
  };

  it("yalnızca dar uzak panel çizilir", async () => {
    await setup({ layout: "single" });
    expect(screen.queryByRole("region", { name: "Yerel dosyalar" })).toBeNull();
    expect(screen.getAllByRole("columnheader")).toHaveLength(2);
    expect(pane("Uzak").getAttribute("data-fm-accept")).toBe("0");
    expectAccessibleNames(document.body);
  });

  it("İndir klasör seçtirir ve oraya indirir; vazgeçilirse indirmez", async () => {
    const { ipc } = await setup({ layout: "single" });
    dialogOpen.mockResolvedValueOnce(null);
    await menuAction(rowIn("Uzak", "b.txt"), "İndir");
    expect(ipc.called("sftp_download")).toBe(false);
    dialogOpen.mockResolvedValueOnce("/dl");
    await menuAction(rowIn("Uzak", "b.txt"), "İndir");
    expect(dialogOpen).toHaveBeenLastCalledWith({ directory: true, title: "İndirme klasörünü seçin" });
    expect(xfer(ipc, "sftp_download")).toEqual([{ connId: "c1", remotePath: "/srv/b.txt", localPath: "/dl/b.txt" }]);
  });

  it("Dosya yükle çoklu seçimle, Klasör yükle tek klasörle sftp_upload çağırır", async () => {
    const { ipc } = await setup({ layout: "single" });
    dialogOpen.mockResolvedValueOnce(["/x/e.txt", "C:\\y\\f.txt"]);
    await fireEvent.click(screen.getByRole("button", { name: "Dosya yükle" }));
    await flush();
    expect(dialogOpen).toHaveBeenLastCalledWith({ multiple: true, title: "Yüklenecek dosyaları seçin" });
    dialogOpen.mockResolvedValueOnce("/x/proj/");
    await fireEvent.click(screen.getByRole("button", { name: "Klasör yükle" }));
    await flush();
    expect(dialogOpen).toHaveBeenLastCalledWith({ directory: true, title: "Yüklenecek klasörü seçin" });
    expect(xfer(ipc, "sftp_upload")).toEqual([
      { connId: "c1", localPath: "/x/e.txt", remotePath: "/srv/e.txt" },
      { connId: "c1", localPath: "C:\\y\\f.txt", remotePath: "/srv/f.txt" },
      { connId: "c1", localPath: "/x/proj/", remotePath: "/srv/proj" },
    ]);
  });

  it("dosya seçimi iptal edilirse ya da hata verirse yükleme olmaz", async () => {
    const { ipc } = await setup({ layout: "single" });
    dialogOpen.mockResolvedValueOnce(null);
    await fireEvent.click(screen.getByRole("button", { name: "Dosya yükle" }));
    dialogOpen.mockRejectedValueOnce("izin yok");
    await fireEvent.click(screen.getByRole("button", { name: "Klasör yükle" }));
    await flush();
    expect(ipc.called("sftp_upload")).toBe(false);
    expect(toasts.map((t) => t.message)).toEqual(["izin yok"]);
  });

  it("onCd verilirse 'Terminalde buraya git' geçerli uzak klasörle çağrılır", async () => {
    const onCd = vi.fn();
    await setup({ layout: "single", onCd });
    await fireEvent.contextMenu(within(pane("Uzak")).getByRole("grid").parentElement!);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Terminalde buraya git" }));
    expect(onCd).toHaveBeenCalledWith("/srv");
  });
});

describe("FileManager: terminal dizinini izleme (OSC 7)", () => {
  // rerender tüm props nesnesini değiştirip connId'ye bağlı ana dizin yüklemesini de yeniden tetikler;
  // gerçek üst bileşendeki gibi yalnızca followPath'in değişmesi için tepkisel getter kullanılır.
  function follow(initial: string | null, layout: "single" | "dual" = "single") {
    const m = new SvelteMap([["p", initial]]);
    return {
      props: {
        layout,
        get followPath() {
          return m.get("p") ?? null;
        },
      },
      set: async (p: string | null) => {
        m.set("p", p);
        await flush();
      },
    };
  }

  it("açılışta verilen terminal dizini ana dizin yanıtına ezilmez", async () => {
    const { ipc } = await setup(follow("/var/log").props);
    expect(pathOf("Uzak")).toBe("/var/log");
    expect(rowIn("Uzak", "syslog")).toBeTruthy();
    expect(ipc.argsOf("sftp_list").map((a) => a.path)).toEqual(["/var/log"]);
  });

  it("terminal dizini değişince uzak panel oraya gider", async () => {
    const f = follow(null);
    const { ipc } = await setup(f.props);
    expect(pathOf("Uzak")).toBe("/srv");
    await f.set("/var/log");
    expect(pathOf("Uzak")).toBe("/var/log");
    await f.set("/");
    expect(pathOf("Uzak")).toBe("/");
    expect(ipc.argsOf("sftp_list").map((a) => a.path)).toEqual(["/srv", "/var/log", "/"]);
  });

  it("izleme kapalıyken (null), mutlak olmayan yolda veya aynı dizinde gezinmez", async () => {
    const f = follow("/var/log");
    const { ipc } = await setup(f.props);
    await goTo("Uzak", "/srv");
    for (const p of [null, "~/x", "C:\\Users", "relative/dir", "/srv"]) await f.set(p);
    expect(pathOf("Uzak")).toBe("/srv");
    expect(ipc.argsOf("sftp_list").map((a) => a.path)).toEqual(["/var/log", "/srv"]);
  });

  it("elle gezinme sonraki terminal değişikliğini engellemez", async () => {
    const f = follow("/var/log");
    await setup(f.props);
    await goTo("Uzak", "/srv");
    expect(pathOf("Uzak")).toBe("/srv");
    await f.set("/");
    expect(pathOf("Uzak")).toBe("/");
  });

  it("çift panelde yalnızca uzak panel izler", async () => {
    const f = follow(null, "dual");
    const { ipc } = await setup(f.props);
    await f.set("/var/log");
    expect(pathOf("Uzak")).toBe("/var/log");
    expect(pathOf("Yerel")).toBe("/home/me");
    expect(ipc.argsOf("fs_list")).toHaveLength(1);
  });
});

describe("FileManager: gizli sekme bırakma koruması ve yer imi sıfırlama", () => {
  it("visibility: hidden veya sıfır boyutlu sekmede işletim sistemi bırakması yok sayılır", async () => {
    osDrop.tauri = true;
    settings.confirmTransfer = false;
    const { ipc, container } = await setup({ layout: "single" }, { sftp_upload: () => null });
    const box = pane("Uzak").parentElement!;
    vi.spyOn(box, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, right: 200, bottom: 200, width: 200, height: 200, x: 0, y: 0, toJSON: () => ({}),
    });

    // Etkin olmayan sekme App.svelte'de visibility: hidden ile gizlenir
    (container as HTMLElement).style.visibility = "hidden";
    osDrop.cb?.({ payload: { type: "drop", paths: ["/tmp/gizli.txt"], position: { toLogical: () => ({ x: 50, y: 50 }) } } });
    await flush();
    expect(ipc.called("sftp_upload")).toBe(false);

    // Sıfır boyutlu kutu da yok sayılır
    (container as HTMLElement).style.visibility = "visible";
    vi.spyOn(box, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}),
    });
    osDrop.cb?.({ payload: { type: "drop", paths: ["/tmp/sifir.txt"], position: { toLogical: () => ({ x: 0, y: 0 }) } } });
    await flush();
    expect(ipc.called("sftp_upload")).toBe(false);
  });

  it("bookmarkScope değişince seçili yer imi dizini sıfırlanır", async () => {
    localStorage.setItem("xaxa.fm.bookmarks.s1", JSON.stringify([{ local: "/home/me", remote: "/srv" }]));
    localStorage.setItem("xaxa.fm.bookmarks.s2", JSON.stringify([{ local: "/home/me", remote: "/var/log" }]));
    const scope = new SvelteMap([["s", "s1"]]);
    await setup({
      layout: "dual",
      get bookmarkScope() {
        return scope.get("s") ?? "";
      },
    });
    const select = screen.getByLabelText("Yer imleri") as HTMLSelectElement;
    await fireEvent.change(select, { target: { value: "0" } });
    expect(select.value).toBe("0");

    scope.set("s", "s2");
    await flush();
    expect(select.value).toBe("-1");
  });

  it("OS sürükle-bırak enter/over/leave görsel katmanı yalnızca görünür uzak panelde gösterir", async () => {
    osDrop.tauri = true;
    const { container } = await setup();
    const box = pane("Uzak").parentElement!;
    vi.spyOn(box, "getBoundingClientRect").mockReturnValue({
      left: 100, right: 400, top: 0, bottom: 300, width: 300, height: 300, x: 100, y: 0, toJSON: () => ({}),
    });

    osDrop.cb?.({ payload: { type: "enter", paths: [], position: { toLogical: () => ({ x: 200, y: 100 }) } } });
    await flush();
    expect(screen.getByText("Yüklemek için dosyaları bırakın")).toBeTruthy();

    osDrop.cb?.({ payload: { type: "over", paths: [], position: { toLogical: () => ({ x: 10, y: 100 }) } } });
    await flush();
    expect(screen.queryByText("Yüklemek için dosyaları bırakın")).toBeNull();

    osDrop.cb?.({ payload: { type: "over", paths: [], position: { toLogical: () => ({ x: 200, y: 100 }) } } });
    await flush();
    expect(screen.getByText("Yüklemek için dosyaları bırakın")).toBeTruthy();

    osDrop.cb?.({ payload: { type: "leave", paths: [], position: { toLogical: () => ({ x: 200, y: 100 }) } } });
    await flush();
    expect(screen.queryByText("Yüklemek için dosyaları bırakın")).toBeNull();

    // Gizli sekmede gösterilmez
    (container as HTMLElement).style.visibility = "hidden";
    osDrop.cb?.({ payload: { type: "enter", paths: [], position: { toLogical: () => ({ x: 200, y: 100 }) } } });
    await flush();
    expect(screen.queryByText("Yüklemek için dosyaları bırakın")).toBeNull();
  });

  it("çift panel ok düğmeleri seçim yokken devre dışı, seçimle sayı rozeti gösterir", async () => {
    await setup();
    const upBtn = screen.getByRole("button", { name: "Yükle" }) as HTMLButtonElement;
    const dlBtn = screen.getByRole("button", { name: "İndir" }) as HTMLButtonElement;
    expect(upBtn.disabled).toBe(true);
    expect(dlBtn.disabled).toBe(true);

    await fireEvent.click(rowIn("Yerel", "a.txt"));
    await fireEvent.click(rowIn("Yerel", "c.txt"), { ctrlKey: true });
    expect(upBtn.disabled).toBe(false);
    expect(upBtn.textContent?.trim()).toBe("2");

    await fireEvent.click(rowIn("Uzak", "b.txt"));
    expect(dlBtn.disabled).toBe(false);
    expect(dlBtn.textContent?.trim()).toBe("1");
  });

  it("yer imleri tek panelde de çalışır ve seçim değişince anında gider", async () => {
    const view = await setup({ layout: "single", bookmarkScope: "single-bm" });
    await goTo("Uzak", "/var/log");
    await fireEvent.click(screen.getByRole("button", { name: "Yer imi ekle" }));
    view.unmount();

    await setup({ layout: "single", bookmarkScope: "single-bm" });
    expect(pathOf("Uzak")).toBe("/srv");
    await fireEvent.change(screen.getByRole("combobox", { name: "Yer imleri" }), { target: { value: "0" } });
    await flush();
    expect(pathOf("Uzak")).toBe("/var/log");
  });
});

describe("FileManager: FTP", () => {
  const ftpSetup = (handlers: Record<string, Handler> = {}) =>
    setup({ protocol: "ftp" }, { ftp_home: () => "/srv", ftp_list: lister(remote), ...handlers });

  it("klasör ve dosya kuyruk üzerinden ftp_upload ile gider; var olan klasöre kural iç dosyalara da geçer", async () => {
    settings.overwritePolicy = "newer";
    remote["/srv"].push(ent("/srv/proj", "dir"));
    const { ipc } = await ftpSetup({ ftp_upload: () => undefined });
    await dragTo("Yerel", ["a.txt", "proj"], "Uzak");
    expect(ipc.argsOf("ftp_upload").map(({ transferId, ...rest }) => (expect(typeof transferId).toBe("string"), rest))).toEqual([
      { connId: "c1", localPath: "/home/me/proj", remotePath: "/srv/proj", policy: "newer" },
      { connId: "c1", localPath: "/home/me/a.txt", remotePath: "/srv/a.txt", policy: "overwrite" },
    ]);
    expect(ipc.called("sftp_upload")).toBe(false);
    expect(transfers.map((t) => [t.name, t.ftp, t.status])).toEqual([["proj", true, "done"], ["a.txt", true, "done"]]);
  });

  it("izinler menüsü Unix listesinde açılır ve ftp_chmod çağırır", async () => {
    remote["/srv"] = [{ ...ent("/srv/b.txt"), perms: 0o644 }, ent("/srv/d.txt")];
    const { ipc } = await ftpSetup({ ftp_chmod: () => undefined });
    await fireEvent.contextMenu(rowIn("Uzak", "d.txt"));
    expect(screen.queryByRole("menuitem", { name: "İzinler…" })).toBeNull();
    await fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await fireEvent.contextMenu(rowIn("Uzak", "b.txt"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "İzinler…" }));
    await fireEvent.click(screen.getByRole("button", { name: "Uygula" }));
    await flush();
    expect(ipc.argsOf("ftp_chmod")).toEqual([{ connId: "c1", path: "/srv/b.txt", mode: 0o644 }]);
  });
});
