import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { SvelteMap } from "svelte/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileEntry } from "../lib/api";
import { toasts } from "../lib/toast.svelte";
import { transfers } from "../lib/transfers.svelte";
import FileManager from "./FileManager.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi, type Handler } from "./test-utils";

// settings.svelte.ts yüklenirken matchMedia ister; jsdom'da yok. vi.hoisted içe aktarmalardan önce çalışır.
vi.hoisted(() => {
  window.matchMedia ??= (media: string) =>
    ({ matches: false, media, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
});

const dialogOpen = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: dialogOpen }));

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
    .find((r) => (r as HTMLTableRowElement).cells[0]?.textContent?.trim() === name)!;
const pathOf = (side: "Yerel" | "Uzak") => (within(pane(side)).getByRole("textbox", { name: `${side} yol` }) as HTMLInputElement).value;

async function goTo(side: "Yerel" | "Uzak", p: string) {
  const box = within(pane(side)).getByRole("textbox", { name: `${side} yol` });
  await fireEvent.input(box, { target: { value: p } });
  await fireEvent.keyDown(box, { key: "Enter" });
  await flush();
}

/** Satırı sürükleyip karşı panele bırakır (tarayıcıdaki dataTransfer davranışının gerekli kısmı) */
async function dragTo(from: "Yerel" | "Uzak", names: string[], to: "Yerel" | "Uzak") {
  await fireEvent.click(rowIn(from, names[0]));
  for (const n of names.slice(1)) await fireEvent.click(rowIn(from, n), { ctrlKey: true });
  const data = new Map<string, string>();
  const dataTransfer = {
    setData: (k: string, v: string) => data.set(k, v),
    get types() {
      return [...data.keys()];
    },
    effectAllowed: "",
  };
  await fireEvent.dragStart(rowIn(from, names[0]), { dataTransfer });
  const target = pane(to);
  await fireEvent.dragOver(target, { dataTransfer });
  await fireEvent.drop(target, { dataTransfer });
  await flush();
}

const xfer = (ipc: { argsOf: (c: string) => Record<string, unknown>[] }, cmd: "sftp_upload" | "sftp_download") =>
  ipc.argsOf(cmd).map(({ transferId, ...rest }) => {
    expect(typeof transferId).toBe("string");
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
  clearMocks();
  transfers.splice(0);
  toasts.splice(0);
});

describe("FileManager: çift panel", () => {
  it("yerel ve uzak paneli ana dizinleriyle gösterir", async () => {
    await setup();
    expect(pathOf("Yerel")).toBe("/home/me");
    expect(pathOf("Uzak")).toBe("/srv");
    expect(rowIn("Yerel", "a.txt")).toBeTruthy();
    expect(rowIn("Uzak", "b.txt")).toBeTruthy();
    expectAccessibleNames(document.body);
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

  it("orta düğmeler seçimi yükler/indirir", async () => {
    const { ipc } = await setup();
    await fireEvent.click(rowIn("Yerel", "a.txt"));
    await fireEvent.click(screen.getByRole("button", { name: "Yükle" }));
    await fireEvent.click(rowIn("Uzak", "b.txt"));
    await fireEvent.click(screen.getByRole("button", { name: "İndir" }));
    await flush();
    expect(xfer(ipc, "sftp_upload")).toEqual([{ connId: "c1", localPath: "/home/me/a.txt", remotePath: "/srv/a.txt" }]);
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

  it("Esc ile kapatmak atlamak sayılır", async () => {
    const { ipc } = await setup();
    await dragTo("Yerel", ["a.txt"], "Uzak");
    await fireEvent.keyDown(document.body, { key: "Escape" });
    await flush();
    expect(screen.queryByRole("dialog", { name: "Dosya zaten var" })).toBeNull();
    expect(ipc.called("sftp_upload")).toBe(false);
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
    expect(rowIn("Uzak", "b.txt").getAttribute("draggable")).toBe("false");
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
