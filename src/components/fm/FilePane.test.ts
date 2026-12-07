import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileEntry } from "../../lib/api";
import { toasts } from "../../lib/toast.svelte";
import { transfers } from "../../lib/transfers.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi, type Handler } from "../test-utils";
import FilePane from "./FilePane.svelte";

// settings.svelte.ts yüklenirken matchMedia ister; jsdom'da yok. vi.hoisted içe aktarmalardan önce çalışır.
vi.hoisted(() => {
  window.matchMedia ??= (media: string) =>
    ({ matches: false, media, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
});

type Kind = FileEntry["kind"];
const ent = (dir: string, name: string, kind: Kind, size = 0, mtime: number | null = null, perms: number | null = 0o644): FileEntry => ({
  name,
  path: dir === "/" ? `/${name}` : `${dir}/${name}`,
  kind,
  size,
  mtime,
  perms,
});

/** Uzak ağaç: her test kendi kopyasını alır (mkdir vb. değiştirebilir) */
function remoteTree(): Record<string, FileEntry[]> {
  return {
    "/": [ent("/", "home", "dir", 4096)],
    "/home": [ent("/home", "u", "dir", 4096)],
    "/home/u": [
      ent("/home/u", "src", "dir", 4096, 50, 0o755),
      ent("/home/u", "docs", "dir", 4096, 60, 0o700),
      ent("/home/u", "b.log", "file", 100, 300, 0o600),
      ent("/home/u", "a.txt", "file", 300, 200, 0o644),
      ent("/home/u", ".bashrc", "file", 50, 100, 0o644),
      ent("/home/u", "link", "symlink", 10, 400, 0o777),
    ],
    "/home/u/docs": [ent("/home/u/docs", "readme.md", "file", 5)],
    "/home/u/src": [],
  };
}

function lister(tree: Record<string, FileEntry[]>): Handler {
  return (a) => {
    const l = tree[String(a.path)];
    if (!l) throw "Böyle bir dosya yok";
    return structuredClone(l);
  };
}

let tree: Record<string, FileEntry[]>;

async function remote(props: Record<string, unknown> = {}, handlers: Record<string, Handler> = {}) {
  const ipc = mockApi({ sftp_home: () => "/home/u", sftp_list: lister(tree), sftp_read_text: () => "", ...handlers });
  const r = render(FilePane, { side: "remote", connId: "c1", ...props });
  await flush();
  return { ...r, ipc };
}

const grid = () => screen.getByRole("grid");
const rows = () => within(grid()).queryAllByRole("row").filter((r) => r.id);
const names = () => rows().map((r) => (r as HTMLTableRowElement).cells[0].textContent?.trim());
const row = (name: string) => rows().find((r) => (r as HTMLTableRowElement).cells[0].textContent?.trim() === name)!;
const selectedNames = () => rows().filter((r) => r.getAttribute("aria-selected") === "true").map((r) => (r as HTMLTableRowElement).cells[0].textContent?.trim());
const status = () => document.querySelector("[aria-live=polite]")?.textContent?.trim();
const pathBox = (side = "Uzak") => screen.getByRole("textbox", { name: `${side} yol` }) as HTMLInputElement;
const key = (k: string, mods: KeyboardEventInit = {}) => fireEvent.keyDown(grid(), { key: k, ...mods });
const menuItems = () => screen.queryAllByRole("menuitem").map((b) => b.textContent?.trim());
const listCalls = (ipc: { argsOf: (c: string) => Record<string, unknown>[] }, cmd = "sftp_list") => ipc.argsOf(cmd).map((a) => a.path);
const toastMessages = () => toasts.map((t) => t.message);
const modal = (name: string) => screen.getByRole("dialog", { name });

beforeEach(() => {
  tree = remoteTree();
  localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  clearMocks();
  toasts.splice(0);
});

describe("FilePane: listeleme", () => {
  it("uzak: ana dizini sftp_home + sftp_list ile listeler; klasörler önce, gizli dosyalar gizli", async () => {
    const { ipc } = await remote();
    expect(ipc.argsOf("sftp_home")).toEqual([{ connId: "c1" }]);
    expect(ipc.argsOf("sftp_list")).toEqual([{ connId: "c1", path: "/home/u" }]);
    expect(pathBox().value).toBe("/home/u");
    expect(names()).toEqual(["docs", "src", "a.txt", "b.log", "link"]);
    expect(status()).toBe("5 öğe");
    expect(screen.getByRole("region", { name: "Uzak dosyalar" })).toBeTruthy();
    // boyut, izin sütunları
    const a = row("a.txt") as HTMLTableRowElement;
    expect(a.cells[1].textContent?.trim()).toBe("300 B");
    expect(a.cells[3].textContent?.trim()).toBe("-rw-r--r--");
    expect((row("docs") as HTMLTableRowElement).cells[1].textContent?.trim()).toBe("");
    expect((row("docs") as HTMLTableRowElement).cells[3].textContent?.trim()).toBe("drwx------");
    expect((row("link") as HTMLTableRowElement).cells[3].textContent?.trim()).toBe("lrwxrwxrwx");
    expectAccessibleNames(document.body);
  });

  it("yerel: fs_home + fs_list kullanır; uzak işlem düğmeleri yoktur", async () => {
    const ipc = mockApi({ fs_home: () => "/home/me", fs_list: () => [ent("/home/me", "x.txt", "file", 1)] });
    render(FilePane, { side: "local", connId: "c1" });
    await flush();
    expect(ipc.argsOf("fs_list")).toEqual([{ path: "/home/me" }]);
    expect(ipc.called("sftp_list")).toBe(false);
    expect(names()).toEqual(["x.txt"]);
    expect(screen.getByRole("region", { name: "Yerel dosyalar" })).toBeTruthy();
    expect(screen.getByRole("grid", { name: "Yerel dosya listesi" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Yeni klasör" })).toBeNull();
    expectAccessibleNames(document.body);
  });

  it("dar görünümde yalnızca Ad ve Boyut sütunları", async () => {
    await remote({ compact: true });
    expect(screen.getAllByRole("columnheader").map((h) => h.textContent?.trim())).toEqual(["Ad", "Boyut"]);
  });

  it("yüklenirken 'Yükleniyor…' ve aria-busy gösterilir", async () => {
    let resolve!: (v: FileEntry[]) => void;
    await remote({}, { sftp_list: () => new Promise((r) => (resolve = r)) });
    expect(screen.getByText("Yükleniyor…")).toBeTruthy();
    expect(grid().getAttribute("aria-busy")).toBe("true");
    resolve([ent("/home/u", "a", "file")]);
    await flush();
    expect(screen.queryByText("Yükleniyor…")).toBeNull();
    expect(grid().getAttribute("aria-busy")).toBe("false");
    expect(names()).toEqual(["a"]);
  });

  it("boş klasörde 'Klasör boş.' gösterilir", async () => {
    tree["/home/u"] = [];
    await remote();
    expect(screen.getByText("Klasör boş.")).toBeTruthy();
    expect(status()).toBe("0 öğe");
  });

  it("ana dizin alınamazsa hata gösterilir; 'Tekrar dene' yeniden yükler", async () => {
    let fail = true;
    const { ipc } = await remote(
      {},
      {
        sftp_home: () => {
          if (fail) throw "SFTP kanalı açılamadı";
          return "/home/u";
        },
      },
    );
    expect(screen.getByRole("alert").textContent).toContain("SFTP kanalı açılamadı");
    expect(toastMessages()).toEqual(["Uzak ana dizin alınamadı: SFTP kanalı açılamadı"]);
    expect(screen.queryByRole("grid")).toBeNull();
    expectAccessibleNames(document.body);
    fail = false;
    await fireEvent.click(screen.getByRole("button", { name: "Tekrar dene" }));
    await flush();
    expect(ipc.argsOf("sftp_home")).toHaveLength(2);
    expect(names()).toEqual(["docs", "src", "a.txt", "b.log", "link"]);
    expect(screen.queryByText("SFTP kanalı açılamadı")).toBeNull();
  });

  it("ilk listeleme hatası panelde gösterilir", async () => {
    delete tree["/home/u"];
    await remote();
    expect(screen.getByRole("alert").textContent).toContain("Böyle bir dosya yok");
    expect(toastMessages()).toEqual(["/home/u: Böyle bir dosya yok"]);
  });

  it("yenileme hatasında mevcut liste korunur, hata satırı gösterilir", async () => {
    await remote();
    delete tree["/home/u"];
    await key("F5");
    await flush();
    expect(names()).toEqual(["docs", "src", "a.txt", "b.log", "link"]);
    expect(within(grid()).getByText("Böyle bir dosya yok")).toBeTruthy();
  });
});

describe("FilePane: sıralama", () => {
  const header = (n: string) => screen.getByRole("columnheader", { name: n });
  const sortBtn = (n: string) => screen.getByRole("button", { name: n });

  it("varsayılan Ad artan; aynı sütun yön değiştirir; klasörler her zaman önce", async () => {
    await remote();
    expect(header("Ad").getAttribute("aria-sort")).toBe("ascending");
    expect(header("Boyut").getAttribute("aria-sort")).toBe("none");
    await fireEvent.click(sortBtn("Ad"));
    expect(header("Ad").getAttribute("aria-sort")).toBe("descending");
    expect(names()).toEqual(["src", "docs", "link", "b.log", "a.txt"]);
  });

  it("Boyut: artan/azalan, eşitlikte ada göre", async () => {
    await remote();
    await fireEvent.click(sortBtn("Boyut"));
    expect(header("Boyut").getAttribute("aria-sort")).toBe("ascending");
    expect(header("Ad").getAttribute("aria-sort")).toBe("none");
    expect(names()).toEqual(["docs", "src", "link", "b.log", "a.txt"]);
    await fireEvent.click(sortBtn("Boyut"));
    expect(header("Boyut").getAttribute("aria-sort")).toBe("descending");
    expect(names()).toEqual(["src", "docs", "a.txt", "b.log", "link"]);
  });

  it("Değiştirilme ve İzinler sütunlarına göre sıralar; yeni sütun artan başlar", async () => {
    await remote();
    await fireEvent.click(sortBtn("Değiştirilme"));
    expect(names()).toEqual(["src", "docs", "a.txt", "b.log", "link"]);
    await fireEvent.click(sortBtn("Değiştirilme"));
    await fireEvent.click(sortBtn("İzinler"));
    expect(header("İzinler").getAttribute("aria-sort")).toBe("ascending");
    expect(names()).toEqual(["docs", "src", "b.log", "a.txt", "link"]);
  });
});

describe("FilePane: sıralama tercihi", () => {
  it("sıralama taraf başına saklanır ve açılışta uygulanır", async () => {
    const first = await remote();
    await fireEvent.click(screen.getByRole("button", { name: "Boyut" }));
    await fireEvent.click(screen.getByRole("button", { name: "Boyut" }));
    expect(localStorage.getItem("xaxa.fm.sort.remote")).toBe("size:desc");
    expect(localStorage.getItem("xaxa.fm.sort.local")).toBeNull();
    first.unmount();
    await remote();
    expect(names()).toEqual(["src", "docs", "a.txt", "b.log", "link"]);
  });

  it("bozuk kayıt yok sayılır", async () => {
    localStorage.setItem("xaxa.fm.sort.remote", "yok:desc");
    await remote();
    expect(screen.getByRole("columnheader", { name: "Ad" }).getAttribute("aria-sort")).toBe("ascending");
  });
});

describe("FilePane: gezinme", () => {
  it("klasöre çift tıklamak içine girer, yol ve liste güncellenir", async () => {
    const { ipc } = await remote();
    await fireEvent.dblClick(row("docs"));
    await flush();
    expect(listCalls(ipc).at(-1)).toBe("/home/u/docs");
    expect(pathBox().value).toBe("/home/u/docs");
    expect(names()).toEqual(["readme.md"]);
  });

  it("Enter imleçteki klasöre girer; Backspace üst dizine çıkıp geldiği klasörü seçer", async () => {
    await remote();
    await fireEvent.click(row("src"));
    await key("Enter");
    await flush();
    expect(pathBox().value).toBe("/home/u/src");
    expect(screen.getByText("Klasör boş.")).toBeTruthy();
    await key("Backspace");
    await flush();
    expect(pathBox().value).toBe("/home/u");
    expect(selectedNames()).toEqual(["src"]);
    expect(grid().getAttribute("aria-activedescendant")).toBe(row("src").id);
  });

  it("Yukarı düğmesi kökte devre dışıdır", async () => {
    await remote();
    const upBtn = screen.getByRole("button", { name: "Yukarı" }) as HTMLButtonElement;
    await fireEvent.click(upBtn);
    await flush();
    expect(pathBox().value).toBe("/home");
    expect(selectedNames()).toEqual(["u"]);
    await fireEvent.click(upBtn);
    await flush();
    expect(pathBox().value).toBe("/");
    expect(upBtn.disabled).toBe(true);
  });

  it("açılış yolu varsa oraya döner; açılamazsa ana dizine düşer", async () => {
    const { ipc, unmount } = await remote({ initialPath: "/home/u/docs" });
    expect(pathBox().value).toBe("/home/u/docs");
    expect(ipc.called("sftp_home")).toBe(false);
    unmount();
    clearMocks();
    const again = await remote({ initialPath: "/silindi" });
    expect(pathBox().value).toBe("/home/u");
    expect(listCalls(again.ipc)).toEqual(["/silindi", "/home/u"]);
    expect(toastMessages()).toEqual([]);
  });

  it("Ana dizin düğmesi ana dizine döner", async () => {
    await remote();
    await fireEvent.dblClick(row("docs"));
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "Ana dizin" }));
    await flush();
    expect(pathBox().value).toBe("/home/u");
  });

  it("yol kutusunda Enter girilen yola gider", async () => {
    const { ipc } = await remote();
    await fireEvent.input(pathBox(), { target: { value: "  /home/u/docs " } });
    await fireEvent.keyDown(pathBox(), { key: "Enter" });
    await flush();
    expect(listCalls(ipc).at(-1)).toBe("/home/u/docs");
    expect(names()).toEqual(["readme.md"]);
  });

  it("geçersiz yol: hata bildirilir, yol kutusu ve liste eski haline döner", async () => {
    await remote();
    await fireEvent.input(pathBox(), { target: { value: "/yok" } });
    await fireEvent.keyDown(pathBox(), { key: "Enter" });
    await flush();
    expect(toastMessages()).toEqual(["/yok: Böyle bir dosya yok"]);
    expect(pathBox().value).toBe("/home/u");
    expect(names()).toEqual(["docs", "src", "a.txt", "b.log", "link"]);
    expect(screen.queryByText("Böyle bir dosya yok")).toBeNull();
  });

  it("yol kutusunda Esc düzenlemeyi geri alır", async () => {
    await remote();
    await fireEvent.input(pathBox(), { target: { value: "/baska" } });
    await fireEvent.keyDown(pathBox(), { key: "Escape" });
    expect(pathBox().value).toBe("/home/u");
  });

  it("geç gelen eski yanıt yeni gezinmeyi ezmez", async () => {
    const pending: Record<string, (v: FileEntry[]) => void> = {};
    await remote(
      {},
      {
        sftp_list: (a) => {
          const p = String(a.path);
          if (p === "/yavas") return new Promise((r) => (pending[p] = r));
          return lister(tree)(a);
        },
      },
    );
    await fireEvent.input(pathBox(), { target: { value: "/yavas" } });
    await fireEvent.keyDown(pathBox(), { key: "Enter" });
    await fireEvent.dblClick(row("docs"));
    await flush();
    pending["/yavas"]([ent("/yavas", "eski", "file")]);
    await flush();
    expect(pathBox().value).toBe("/home/u/docs");
    expect(names()).toEqual(["readme.md"]);
  });

  it("sembolik bağ klasörse içine girer, değilse düzenleyicide açılır", async () => {
    tree["/home/u/link"] = [ent("/home/u/link", "hedef", "file")];
    const { ipc } = await remote();
    await fireEvent.dblClick(row("link"));
    await flush();
    expect(pathBox().value).toBe("/home/u/link");
    expect(names()).toEqual(["hedef"]);

    delete tree["/home/u/link"];
    await fireEvent.click(screen.getByRole("button", { name: "Yukarı" }));
    await flush();
    await fireEvent.dblClick(row("link"));
    await flush();
    expect(pathBox().value).toBe("/home/u");
    expect(toastMessages()).toEqual([]);
    expect(ipc.argsOf("sftp_read_text")).toEqual([{ connId: "c1", path: "/home/u/link" }]);
  });

  it("uzak dosyaya çift tıklamak düzenleyiciyi açar", async () => {
    const { ipc } = await remote();
    await fireEvent.dblClick(row("a.txt"));
    await flush();
    expect(ipc.argsOf("sftp_read_text")).toEqual([{ connId: "c1", path: "/home/u/a.txt" }]);
    expect(screen.getByRole("dialog", { name: "Düzenle: /home/u/a.txt" })).toBeTruthy();
  });

  it("yerel Windows yolları: üst dizin sürücü köküne, oradan sürücü listesine çıkar", async () => {
    const local: Record<string, FileEntry[]> = {
      "C:\\Users": [{ name: "me", path: "C:\\Users\\me", kind: "dir", size: 0, mtime: null, perms: null }],
      "C:\\": [{ name: "Users", path: "C:\\Users", kind: "dir", size: 0, mtime: null, perms: null }],
      "": [{ name: "C:\\", path: "C:\\", kind: "dir", size: 0, mtime: null, perms: null }],
    };
    const ipc = mockApi({ fs_home: () => "C:\\Users", fs_list: lister(local) });
    render(FilePane, { side: "local", connId: "c1" });
    await flush();
    await fireEvent.click(row("me"));
    await key("Backspace");
    await flush();
    expect(pathBox("Yerel").value).toBe("C:\\");
    expect(selectedNames()).toEqual(["Users"]);
    await key("Backspace");
    await flush();
    expect(pathBox("Yerel").value).toBe("");
    expect(names()).toEqual(["C:\\"]);
    expect((screen.getByRole("button", { name: "Yukarı" }) as HTMLButtonElement).disabled).toBe(true);
    expect(listCalls(ipc, "fs_list")).toEqual(["C:\\Users", "C:\\", ""]);
  });
});

describe("FilePane: gizli dosyalar ve süzgeç", () => {
  it("gizli dosya düğmesi nokta ile başlayanları gösterir ve tercihi saklar", async () => {
    await remote();
    const btn = screen.getByRole("button", { name: "Gizli dosyaları göster" });
    expect(btn.getAttribute("aria-pressed")).toBe("false");
    expect(names()).not.toContain(".bashrc");
    await fireEvent.click(btn);
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    expect(names()).toContain(".bashrc");
    expect(localStorage.getItem("xaxa.fm.showHidden")).toBe("1");
    await fireEvent.click(btn);
    expect(names()).not.toContain(".bashrc");
    expect(localStorage.getItem("xaxa.fm.showHidden")).toBe("0");
  });

  it("saklanan tercih açılışta uygulanır", async () => {
    localStorage.setItem("xaxa.fm.showHidden", "1");
    await remote();
    expect(names()).toContain(".bashrc");
  });

  it("süzgeç ada göre (büyük/küçük harf duyarsız) süzer; eşleşme yoksa bildirir; gezinince sıfırlanır", async () => {
    await remote();
    const box = screen.getByRole("textbox", { name: "Dosya adına göre süz" }) as HTMLInputElement;
    await fireEvent.input(box, { target: { value: "LOG" } });
    expect(names()).toEqual(["b.log"]);
    await fireEvent.input(box, { target: { value: "zzz" } });
    expect(screen.getByText("Eşleşen öğe yok.")).toBeTruthy();
    await fireEvent.input(box, { target: { value: "doc" } });
    await fireEvent.dblClick(row("docs"));
    await flush();
    expect(box.value).toBe("");
  });
});

describe("FilePane: seçim ve klavye", () => {
  it("tıklama tek seçer; Ctrl+tıklama ekler/çıkarır; Shift+tıklama aralık seçer", async () => {
    await remote();
    await fireEvent.click(row("src"));
    expect(selectedNames()).toEqual(["src"]);
    expect(status()).toBe("5 öğe · 1 seçili");
    await fireEvent.click(row("b.log"), { ctrlKey: true });
    expect(selectedNames()).toEqual(["src", "b.log"]);
    await fireEvent.click(row("src"), { metaKey: true });
    expect(selectedNames()).toEqual(["b.log"]);
    await fireEvent.click(row("link"), { shiftKey: true });
    // çapa son Ctrl+tıklanan satırdır (src)
    expect(selectedNames()).toEqual(["src", "a.txt", "b.log", "link"]);
    await fireEvent.click(row("docs"));
    await fireEvent.click(row("a.txt"), { shiftKey: true });
    expect(selectedNames()).toEqual(["docs", "src", "a.txt"]);
  });

  it("başka klasöre geçince Shift+tıklama eski klasörün çapasını kullanmaz", async () => {
    for (const n of ["w.md", "x.md", "y.md", "z.md"]) tree["/home/u/docs"].push(ent("/home/u/docs", n, "file"));
    await remote();
    await fireEvent.click(row("a.txt"));
    await fireEvent.dblClick(row("docs"));
    await flush();
    await fireEvent.click(row("z.md"), { shiftKey: true });
    expect(selectedNames()).toEqual(["z.md"]);
  });

  it("süzgeç listeyi daraltınca Shift+tıklama yalnızca görünen öğeleri seçer", async () => {
    await remote();
    await fireEvent.click(row("link"));
    await fireEvent.input(screen.getByRole("textbox", { name: "Dosya adına göre süz" }), { target: { value: "." } });
    expect(names()).toEqual(["a.txt", "b.log"]);
    await fireEvent.click(row("b.log"), { shiftKey: true });
    expect(selectedNames()).toEqual(["b.log"]);
    expect(status()).toBe("2 öğe · 1 seçili · 100 B");
  });

  it("boş alana tıklamak seçimi temizler", async () => {
    await remote();
    await fireEvent.click(row("src"));
    await fireEvent.click(grid().parentElement!);
    expect(selectedNames()).toEqual([]);
  });

  it("oklar, Home/End, PageUp/PageDown imleci taşır; Shift ile aralık seçer", async () => {
    await remote();
    await key("ArrowDown");
    expect(selectedNames()).toEqual(["docs"]);
    await key("ArrowDown");
    await key("ArrowDown", { shiftKey: true });
    expect(selectedNames()).toEqual(["src", "a.txt"]);
    await key("End");
    expect(selectedNames()).toEqual(["link"]);
    await key("ArrowDown");
    expect(selectedNames()).toEqual(["link"]);
    await key("Home");
    expect(selectedNames()).toEqual(["docs"]);
    await key("ArrowUp");
    expect(selectedNames()).toEqual(["docs"]);
    await key("PageDown");
    expect(selectedNames()).toEqual(["link"]);
    await key("PageUp", { shiftKey: true });
    expect(selectedNames()).toEqual(["docs", "src", "a.txt", "b.log", "link"]);
  });

  it("Ctrl+A hepsini seçer; tuşlar yalnızca liste odaktayken işlenir", async () => {
    await remote();
    await key("a", { ctrlKey: true });
    expect(selectedNames()).toEqual(["docs", "src", "a.txt", "b.log", "link"]);
    await fireEvent.click(row("docs"));
    await fireEvent.keyDown(row("docs"), { key: "ArrowDown" });
    expect(selectedNames()).toEqual(["docs"]);
  });

  it("F5 listeyi yeniler", async () => {
    const { ipc } = await remote();
    await key("F5");
    await flush();
    expect(listCalls(ipc)).toEqual(["/home/u", "/home/u"]);
  });

  it("toolbar indir düğmesi seçim yokken devre dışı, seçimle ontransfer çağırır", async () => {
    const ontransfer = vi.fn();
    await remote({ ontransfer });
    const btn = screen.getByRole("button", { name: "Seçilenleri indir" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    await fireEvent.click(row("a.txt"));
    await fireEvent.click(row("b.log"), { ctrlKey: true });
    await fireEvent.click(btn);
    expect(ontransfer).toHaveBeenCalledWith([tree["/home/u"][3], tree["/home/u"][2]]);
  });

  it("Dosya/Klasör yükle düğmeleri onupload'ı doğru bayrakla çağırır", async () => {
    const onupload = vi.fn();
    await remote({ onupload });
    await fireEvent.click(screen.getByRole("button", { name: "Dosya yükle" }));
    await fireEvent.click(screen.getByRole("button", { name: "Klasör yükle" }));
    expect(onupload.mock.calls).toEqual([[false], [true]]);
  });
});

describe("FilePane: klasör oluştur / yeniden adlandır / sil", () => {
  const nameBox = () => screen.getByRole("textbox", { name: "Ad" }) as HTMLInputElement;

  it("Yeni klasör: sftp_mkdir tam yolla çağrılır, liste yenilenir ve yeni klasör seçilir", async () => {
    const { ipc } = await remote(
      {},
      {
        sftp_mkdir: (a) => {
          tree["/home/u"].push(ent("/home/u", String(a.path).split("/").pop()!, "dir"));
        },
      },
    );
    await fireEvent.click(screen.getByRole("button", { name: "Yeni klasör" }));
    expect(modal("Yeni klasör")).toBeTruthy();
    expectAccessibleNames(document.body);
    await fireEvent.input(nameBox(), { target: { value: " yeni " } });
    await fireEvent.click(screen.getByRole("button", { name: "Oluştur" }));
    await flush();
    expect(ipc.argsOf("sftp_mkdir")).toEqual([{ connId: "c1", path: "/home/u/yeni" }]);
    expect((document.querySelector("dialog[aria-label='Yeni klasör']") as HTMLDialogElement).open).toBe(false);
    expect(selectedNames()).toEqual(["yeni"]);
  });

  it("kökte yeni klasör yolu tek eğik çizgiyle birleşir", async () => {
    const { ipc } = await remote();
    await fireEvent.input(pathBox(), { target: { value: "/" } });
    await fireEvent.keyDown(pathBox(), { key: "Enter" });
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "Yeni klasör" }));
    await fireEvent.input(nameBox(), { target: { value: "opt" } });
    await fireEvent.click(screen.getByRole("button", { name: "Oluştur" }));
    await flush();
    expect(ipc.argsOf("sftp_mkdir")).toEqual([{ connId: "c1", path: "/opt" }]);
  });

  it.each([
    ["", "Ad boş olamaz."],
    ["a/b", "Ad “/” içeremez."],
    [".", "Geçersiz ad."],
    ["..", "Geçersiz ad."],
    ["docs", "Bu adda bir öğe zaten var."],
  ])("geçersiz klasör adı %j: %s; çağrı yapılmaz", async (v, msg) => {
    const { ipc } = await remote();
    await fireEvent.click(screen.getByRole("button", { name: "Yeni klasör" }));
    await fireEvent.input(nameBox(), { target: { value: v } });
    await fireEvent.click(screen.getByRole("button", { name: "Oluştur" }));
    await flush();
    expect(screen.getByRole("alert").textContent).toBe(msg);
    expect(nameBox().getAttribute("aria-invalid")).toBe("true");
    expect(ipc.called("sftp_mkdir")).toBe(false);
  });

  it("sunucu hatası iletişim kutusunda gösterilir, kutu açık kalır", async () => {
    await remote(
      {},
      {
        sftp_mkdir: () => {
          throw "İzin reddedildi";
        },
      },
    );
    await fireEvent.click(screen.getByRole("button", { name: "Yeni klasör" }));
    await fireEvent.input(nameBox(), { target: { value: "x" } });
    await fireEvent.click(screen.getByRole("button", { name: "Oluştur" }));
    await flush();
    expect(screen.getByRole("alert").textContent).toBe("İzin reddedildi");
    expect((document.querySelector("dialog[aria-label='Yeni klasör']") as HTMLDialogElement).open).toBe(true);
  });

  const inlineBox = () => within(grid()).queryByRole("textbox", { name: "Yeniden adlandır" }) as HTMLInputElement | null;
  /** Satır içi kutunun odak/seçim karesini çalıştırır */
  const frame = () => new Promise((r) => requestAnimationFrame(r));

  it("F2 satır içinde yeniden adlandırır: uzantısız ad seçili, Enter sftp_rename'i tam yollarla çağırır", async () => {
    const { ipc } = await remote();
    await fireEvent.click(row("a.txt"));
    await key("F2");
    expect(document.querySelector("dialog[open]")).toBeNull();
    const box = inlineBox()!;
    expect(box.value).toBe("a.txt");
    await frame();
    expect([document.activeElement, box.selectionStart, box.selectionEnd]).toEqual([box, 0, 1]);
    await fireEvent.input(box, { target: { value: "c.txt" } });
    await fireEvent.keyDown(box, { key: "Enter" });
    await flush();
    expect(ipc.argsOf("sftp_rename")).toEqual([{ connId: "c1", from: "/home/u/a.txt", to: "/home/u/c.txt" }]);
    expect(inlineBox()).toBeNull();
    expect(document.activeElement).toBe(grid());
  });

  it("Esc vazgeçer; ad değişmezse çağrı yapılmaz; odak kaybı kaydeder", async () => {
    const { ipc } = await remote({}, { sftp_rename: () => null });
    await fireEvent.click(row("a.txt"));
    await key("F2");
    await fireEvent.input(inlineBox()!, { target: { value: "x.txt" } });
    await fireEvent.keyDown(inlineBox()!, { key: "Escape" });
    expect(inlineBox()).toBeNull();
    await key("F2");
    await fireEvent.keyDown(inlineBox()!, { key: "Enter" });
    await flush();
    expect(ipc.called("sftp_rename")).toBe(false);
    await key("F2");
    await fireEvent.input(inlineBox()!, { target: { value: "y.txt" } });
    await fireEvent.blur(inlineBox()!);
    await flush();
    expect(ipc.argsOf("sftp_rename")).toEqual([{ connId: "c1", from: "/home/u/a.txt", to: "/home/u/y.txt" }]);
  });

  it("geçersiz ad bildirilir: Enter'da kutu açık kalır, odak kaybında vazgeçilir", async () => {
    const { ipc } = await remote();
    await fireEvent.click(row("a.txt"));
    await key("F2");
    await fireEvent.input(inlineBox()!, { target: { value: "docs" } });
    await fireEvent.keyDown(inlineBox()!, { key: "Enter" });
    await flush();
    expect(toastMessages()).toEqual(["Bu adda bir öğe zaten var."]);
    expect(inlineBox()).not.toBeNull();
    await fireEvent.input(inlineBox()!, { target: { value: "a/b" } });
    await fireEvent.blur(inlineBox()!);
    await flush();
    expect(inlineBox()).toBeNull();
    expect(ipc.called("sftp_rename")).toBe(false);
  });

  it("seçili öğenin adına yavaş ikinci tıklama yeniden adlandırır; çift tıklama yeniden adlandırmaz", async () => {
    await remote();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const name = () => row("a.txt").querySelector("[data-name]")!;
      await fireEvent.click(name(), { detail: 1 });
      await fireEvent.click(name(), { detail: 1 });
      await fireEvent.dblClick(name());
      vi.advanceTimersByTime(600);
      await tick();
      expect(inlineBox()).toBeNull();
      await fireEvent.click(name(), { detail: 1 });
      vi.advanceTimersByTime(600);
      await tick();
      expect(inlineBox()?.value).toBe("a.txt");
    } finally {
      vi.useRealTimers();
    }
  });

  it("Delete onay ister; onaylanınca seçili her öğe için sftp_remove çağrılır (klasör özyinelemeli, bağ değil)", async () => {
    const { ipc } = await remote();
    await fireEvent.click(row("docs"));
    await fireEvent.click(row("a.txt"), { ctrlKey: true });
    await fireEvent.click(row("link"), { ctrlKey: true });
    await key("Delete");
    const dlg = modal("Silmeyi onayla");
    expect(dlg.textContent).toContain("Klasörler tüm içerikleriyle birlikte kalıcı olarak silinecek.");
    expect(dlg.textContent).toContain("docs/ (özyinelemeli)");
    expect(ipc.called("sftp_remove")).toBe(false);
    expectAccessibleNames(document.body);
    await fireEvent.click(screen.getByRole("button", { name: "3 öğeyi sil" }));
    await flush();
    expect(ipc.argsOf("sftp_remove")).toEqual([
      { connId: "c1", path: "/home/u/docs", recursive: true },
      { connId: "c1", path: "/home/u/a.txt", recursive: false },
      { connId: "c1", path: "/home/u/link", recursive: false },
    ]);
    expect((dlg as HTMLDialogElement).open).toBe(false);
    expect(listCalls(ipc)).toEqual(["/home/u", "/home/u"]);
  });

  it("yalnızca dosya silinirken klasör uyarısı çıkmaz; Vazgeç silmez", async () => {
    const { ipc } = await remote();
    await fireEvent.click(row("a.txt"));
    await key("Delete");
    const dlg = modal("Silmeyi onayla");
    expect(dlg.textContent).toContain("Aşağıdaki öğeler kalıcı olarak silinecek.");
    expect(dlg.textContent).not.toContain("Klasörler");
    await fireEvent.click(screen.getByRole("button", { name: "Vazgeç" }));
    await flush();
    expect(ipc.called("sftp_remove")).toBe(false);
    expect((dlg as HTMLDialogElement).open).toBe(false);
  });

  it("silme hatası bildirilir, diğer öğeler yine silinir", async () => {
    const { ipc } = await remote(
      {},
      {
        sftp_remove: (a) => {
          if (a.path === "/home/u/a.txt") throw "meşgul";
        },
      },
    );
    await fireEvent.click(row("a.txt"));
    await fireEvent.click(row("b.log"), { ctrlKey: true });
    await key("Delete");
    await fireEvent.click(screen.getByRole("button", { name: "2 öğeyi sil" }));
    await flush();
    expect(ipc.argsOf("sftp_remove").map((a) => a.path)).toEqual(["/home/u/a.txt", "/home/u/b.log"]);
    expect(toastMessages()).toEqual(["a.txt: meşgul"]);
  });

  it("silme onaylanınca modal hemen kapanır ve arka planda silerken durum göstergesi gösterir", async () => {
    let finish!: () => void;
    const { ipc } = await remote({}, { sftp_remove: () => new Promise<void>((r) => { finish = r; }) });
    await fireEvent.click(row("a.txt"));
    await key("Delete");
    const dlg = modal("Silmeyi onayla");
    await fireEvent.click(screen.getByRole("button", { name: "1 öğeyi sil" }));
    await flush();
    expect((dlg as HTMLDialogElement).open).toBe(false);
    expect(screen.getByText("1 öğe siliniyor…")).toBeTruthy();
    expect(listCalls(ipc)).toEqual(["/home/u"]);
    finish();
    await flush();
    expect(screen.queryByText("1 öğe siliniyor…")).toBeNull();
    expect(listCalls(ipc)).toEqual(["/home/u", "/home/u"]);
  });

  it("yerel panelde F2 yeniden adlandırır; Delete Geri Dönüşüm Kutusu'na, Shift+Delete kalıcı siler", async () => {
    const ipc = mockApi({ fs_home: () => "/h", fs_list: () => [ent("/h", "x", "file"), ent("/h", "d", "dir")], fs_rename: () => {}, fs_remove: () => {} });
    render(FilePane, { side: "local", connId: "c1" });
    await flush();
    await fireEvent.click(row("x"));
    await key("F2");
    await fireEvent.input(inlineBox()!, { target: { value: "y" } });
    await fireEvent.keyDown(inlineBox()!, { key: "Enter" });
    await flush();
    expect(ipc.argsOf("fs_rename")).toEqual([{ from: "/h/x", to: "/h/y" }]);

    await fireEvent.click(row("x"));
    await fireEvent.click(row("d"), { ctrlKey: true });
    await key("Delete");
    const dlg = modal("Geri Dönüşüm Kutusu'na taşı");
    expect(dlg.textContent).toContain("Aşağıdaki öğeler Geri Dönüşüm Kutusu'na taşınsın mı?");
    expect(dlg.textContent).not.toContain("geri alınamaz");
    await fireEvent.click(within(dlg).getByRole("button", { name: "Geri Dönüşüm Kutusu'na taşı" }));
    await flush();
    expect(ipc.argsOf("fs_trash")).toEqual([{ paths: ["/h/d", "/h/x"] }]);
    expect(ipc.called("fs_remove")).toBe(false);

    await fireEvent.click(row("x"));
    await key("Delete", { shiftKey: true });
    expect(modal("Silmeyi onayla").textContent).toContain("Bu işlem geri alınamaz.");
    await fireEvent.click(screen.getByRole("button", { name: "Kalıcı olarak sil" }));
    await flush();
    expect(ipc.argsOf("fs_remove")).toEqual([{ path: "/h/x", recursive: false }]);
    expect(ipc.argsOf("fs_trash")).toHaveLength(1);
  });

  it("Geri Dönüşüm Kutusu'na taşınamayanlar kalıcı silinmez; yalnızca ayrıca onaylanırsa silinir", async () => {
    const listing = [ent("/h", "a", "file"), ent("/h", "b", "file")];
    const ipc = mockApi({
      fs_home: () => "/h",
      fs_list: () => structuredClone(listing),
      // "a" taşındı, "b" yerinde kaldı
      fs_trash: () => {
        listing.splice(0, 1);
        throw "err.fs.write|error=b: No Recycle Bin on this drive";
      },
      fs_remove: () => {},
    });
    render(FilePane, { side: "local", connId: "c1" });
    await flush();
    await fireEvent.click(row("a"));
    await fireEvent.click(row("b"), { ctrlKey: true });
    await key("Delete");
    await fireEvent.click(screen.getByRole("button", { name: "Geri Dönüşüm Kutusu'na taşı" }));
    await flush();
    expect(ipc.called("fs_remove")).toBe(false);
    expect(toastMessages()).toHaveLength(1);
    const dlg = modal("Silmeyi onayla");
    expect(dlg.textContent).toContain("Geri Dönüşüm Kutusu'na taşınamadı.");
    expect(within(dlg).getAllByRole("listitem").map((li) => li.textContent?.trim())).toEqual(["b"]);
    await fireEvent.click(within(dlg).getByRole("button", { name: "Kalıcı olarak sil" }));
    await flush();
    expect(ipc.argsOf("fs_remove")).toEqual([{ path: "/h/b", recursive: false }]);
  });

  it("yerel Windows panelinde ters eğik çizgili ad reddedilir", async () => {
    const ipc = mockApi({ fs_home: () => "C:\\h", fs_list: () => [] });
    render(FilePane, { side: "local", connId: "c1" });
    await flush();
    await fireEvent.contextMenu(grid());
    await fireEvent.click(screen.getByRole("menuitem", { name: "Yeni klasör" }));
    await fireEvent.input(nameBox(), { target: { value: "a\\b" } });
    await fireEvent.click(screen.getByRole("button", { name: "Oluştur" }));
    await flush();
    expect(screen.getByRole("alert").textContent).toBe("Geçersiz ad.");
    expect(ipc.called("fs_mkdir")).toBe(false);
  });
});

describe("FilePane: bağlam menüsü", () => {
  const cbs = () => ({ ontransfer: vi.fn(), onupload: vi.fn(), oncd: vi.fn() });

  it("uzak dosya için öğeler", async () => {
    await remote(cbs());
    await fireEvent.contextMenu(row("a.txt"));
    expect(selectedNames()).toEqual(["a.txt"]);
    expect(menuItems()).toEqual([
      "Düzenle",
      "Harici editörde aç",
      "İnceleyerek düzenle",
      "İndir",
      "Yükle…",
      "Yeniden adlandır",
      "Taşı…",
      "Sıkıştır (.tar.gz)",
      "İzinler…",
      "Sil",
      "Kuyruğa ekle",
      "Yolu kopyala",
      "Yeni dosya",
      "Yeni klasör",
      "Yenile",
    ]);
    expectAccessibleNames(document.body);
  });

  it("uzak klasör, çoklu seçim ve boş alan için öğeler", async () => {
    await remote(cbs());
    await fireEvent.contextMenu(row("docs"));
    expect(menuItems()).toEqual([
      "Terminalde buraya git",
      "İndir",
      "Yükle…",
      "Yeniden adlandır",
      "Taşı…",
      "Sıkıştır (.tar.gz)",
      "İzinler…",
      "Sil",
      "Kuyruğa ekle",
      "Yolu kopyala",
      "Yeni dosya",
      "Yeni klasör",
      "Yenile",
    ]);
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await fireEvent.click(row("a.txt"), { ctrlKey: true });
    // seçili satıra sağ tıklama seçimi korur
    await fireEvent.contextMenu(row("a.txt"));
    expect(selectedNames()).toEqual(["docs", "a.txt"]);
    expect(menuItems()).toEqual(["İndir", "Yükle…", "Taşı…", "Sıkıştır (.tar.gz)", "İzinler…", "Sil", "Kuyruğa ekle", "Yolu kopyala", "Yeni dosya", "Yeni klasör", "Yenile"]);
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await fireEvent.contextMenu(grid().parentElement!);
    expect(selectedNames()).toEqual([]);
    expect(menuItems()).toEqual(["Terminalde buraya git", "Yükle…", "Yolu kopyala", "Yeni dosya", "Yeni klasör", "Yenile"]);
  });

  it("geri çağrılar verilmezse ilgili öğeler çıkmaz", async () => {
    await remote();
    await fireEvent.contextMenu(row("docs"));
    expect(menuItems()).toEqual(["Yeniden adlandır", "Taşı…", "Sıkıştır (.tar.gz)", "İzinler…", "Sil", "Yolu kopyala", "Yeni dosya", "Yeni klasör", "Yenile"]);
  });

  it("Sıkıştır benzersiz arşiv adıyla çalışır; arşivde Buraya çıkar onaydan sonra çalışır", async () => {
    tree["/home/u"].push(ent("/home/u", "a.txt.tar.gz", "file", 10));
    const { ipc } = await remote({}, { ssh_remote_archive: () => undefined, ssh_remote_extract: () => undefined, sftp_mkdir: () => undefined });
    await fireEvent.contextMenu(row("a.txt"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Sıkıştır (.tar.gz)" }));
    await flush();
    expect(ipc.argsOf("ssh_remote_archive")).toEqual([
      { connId: "c1", dir: "/home/u", names: ["a.txt"], archiveName: "a.txt-1.tar.gz" },
    ]);

    await fireEvent.contextMenu(row("a.txt.tar.gz"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Buraya çıkar" }));
    expect(ipc.argsOf("ssh_remote_extract")).toEqual([]);
    // Varsayılan: arşiv adında yeni klasöre (var olan "a.txt" dosyası yüzünden a.txt-1)
    await fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "a.txt-1 klasörüne çıkar" }));
    await flush();
    expect(ipc.argsOf("sftp_mkdir")).toEqual([{ connId: "c1", path: "/home/u/a.txt-1" }]);
    expect(ipc.argsOf("ssh_remote_extract")).toEqual([
      { connId: "c1", archivePath: "/home/u/a.txt.tar.gz", destDir: "/home/u/a.txt-1" },
    ]);

    await fireEvent.contextMenu(row("a.txt.tar.gz"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Buraya çıkar" }));
    await fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Buraya çıkar (üzerine yaz)" }));
    await flush();
    expect(ipc.argsOf("ssh_remote_extract").at(-1)).toEqual({ connId: "c1", archivePath: "/home/u/a.txt.tar.gz", destDir: "/home/u" });
  });

  it("görsel çift tıkla önizlenir; uzak arama sonucu klasörüne gider", async () => {
    tree["/home/u"].push(ent("/home/u", "logo.png", "file", 10));
    const { ipc } = await remote({}, { sftp_read_bytes: () => "iVBORw0KGgo=", ssh_remote_find: () => ["/home/u/docs/readme.md"] });
    await fireEvent.dblClick(row("logo.png"));
    await flush();
    expect(ipc.argsOf("sftp_read_text")).toEqual([]);
    expect((screen.getByRole("img", { name: "logo.png" }) as HTMLImageElement).src).toBe("data:image/png;base64,iVBORw0KGgo=");
    await fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await flush();

    await fireEvent.click(screen.getByRole("button", { name: "Sunucuda ara" }));
    await fireEvent.input(screen.getByRole("textbox", { name: "Dosya adı içerir" }), { target: { value: "readme" } });
    await fireEvent.click(screen.getByRole("button", { name: "Ara" }));
    await flush();
    expect(ipc.argsOf("ssh_remote_find")).toEqual([{ connId: "c1", dir: "/home/u", query: "readme" }]);
    await fireEvent.click(screen.getByRole("button", { name: "/home/u/docs/readme.md" }));
    await flush();
    expect(ipc.argsOf("sftp_list").at(-1)).toEqual({ connId: "c1", path: "/home/u/docs" });
  });

  it("yerel panel öğeleri", async () => {
    const ipc = mockApi({ fs_home: () => "/h", fs_list: () => [ent("/h", "x", "file")] });
    const ontransfer = vi.fn();
    render(FilePane, { side: "local", connId: "c1", ontransfer });
    await flush();
    await fireEvent.contextMenu(row("x"));
    expect(menuItems()).toEqual(["Düzenle", "Yükle", "Yeniden adlandır", "Sil", "Kuyruğa ekle", "Yolu kopyala", "Yeni dosya", "Yeni klasör", "Yenile"]);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Düzenle" }));
    expect(ipc.argsOf("external_edit_local")).toEqual([{ path: "/h/x", editor: null }]);
    await fireEvent.contextMenu(row("x"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Yükle" }));
    expect(ontransfer).toHaveBeenCalledWith([ent("/h", "x", "file")]);
    await fireEvent.contextMenu(grid().parentElement!);
    expect(menuItems()).toEqual(["Yolu kopyala", "Yeni dosya", "Yeni klasör", "Yenile"]);
  });

  it("İndir, Yükle…, Terminalde buraya git geri çağrıları doğru değerlerle çalışır", async () => {
    const c = cbs();
    await remote(c);
    await fireEvent.contextMenu(row("docs"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Terminalde buraya git" }));
    expect(c.oncd).toHaveBeenLastCalledWith("/home/u/docs");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(grid());
    await fireEvent.contextMenu(grid().parentElement!);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Terminalde buraya git" }));
    expect(c.oncd).toHaveBeenLastCalledWith("/home/u");
    await fireEvent.contextMenu(row("b.log"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "İndir" }));
    expect(c.ontransfer).toHaveBeenCalledWith([tree["/home/u"][2]]);
    await fireEvent.contextMenu(row("b.log"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Yükle…" }));
    expect(c.onupload).toHaveBeenCalledWith(false);
  });

  it("Düzenle düzenleyiciyi, İzinler… izin kutusunu açar; Harici editörde aç external_edit_open çağırır", async () => {
    const { ipc } = await remote({}, { external_edit_open: () => "e1" });
    await fireEvent.contextMenu(row("b.log"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "İzinler…" }));
    expect(modal("İzinler")).toBeTruthy();
    expect((screen.getByLabelText("Sekizlik (octal)") as HTMLInputElement).value).toBe("600");
    await fireEvent.click(screen.getByRole("button", { name: "Vazgeç" }));

    await fireEvent.contextMenu(row("b.log"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Harici editörde aç" }));
    await flush();
    expect(ipc.argsOf("external_edit_open")).toEqual([{ connId: "c1", remotePath: "/home/u/b.log", editor: null }]);

    await fireEvent.contextMenu(row("b.log"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Düzenle" }));
    await flush();
    expect(ipc.argsOf("sftp_read_text")).toEqual([{ connId: "c1", path: "/home/u/b.log" }]);
  });

  it("Sil ve Yeniden adlandır menüden onay/ad kutusunu açar", async () => {
    await remote();
    await fireEvent.contextMenu(row("a.txt"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Sil" }));
    expect(modal("Silmeyi onayla").textContent).toContain("a.txt");
    await fireEvent.click(screen.getByRole("button", { name: "Vazgeç" }));
    await fireEvent.contextMenu(row("a.txt"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Yeniden adlandır" }));
    expect((within(grid()).getByRole("textbox", { name: "Yeniden adlandır" }) as HTMLInputElement).value).toBe("a.txt");
  });

  it("Yolu kopyala seçili öğenin (yoksa geçerli klasörün) yolunu panoya yazar", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await remote();
    await fireEvent.contextMenu(row("a.txt"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Yolu kopyala" }));
    await fireEvent.contextMenu(grid().parentElement!);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Yolu kopyala" }));
    await flush();
    expect(writeText.mock.calls).toEqual([["/home/u/a.txt"], ["/home/u"]]);
    expect(toastMessages()).toEqual(["Yol kopyalandı"]);
  });

  it("Yenile ve Yeni klasör menüden çalışır", async () => {
    const { ipc } = await remote();
    await fireEvent.contextMenu(grid().parentElement!);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Yenile" }));
    await flush();
    expect(listCalls(ipc)).toEqual(["/home/u", "/home/u"]);
    await fireEvent.contextMenu(grid().parentElement!);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Yeni klasör" }));
    expect(modal("Yeni klasör")).toBeTruthy();
  });

  it.each([{ key: "ContextMenu" }, { key: "F10", shiftKey: true }])("klavyeden menü açılır (%o)", async (k) => {
    await remote();
    await key("ArrowDown");
    await key(k.key, k);
    expect(screen.getByRole("menu")).toBeTruthy();
    expect(menuItems()[0]).toBe("Yeniden adlandır");
  });
});

describe("FilePane: sürükleme", () => {
  /** Satırdan basıp `over` öğesine kadar sürükler; `release` false ise bırakmaz */
  async function dragRow(name: string, over: Element, { dist = 40, release = true } = {}) {
    await fireEvent.pointerDown(row(name), { button: 0, clientX: 0, clientY: 0 });
    await fireEvent.pointerMove(over, { clientX: dist, clientY: 0 });
    if (release) await fireEvent.pointerUp(over, { clientX: dist, clientY: 0 });
    await flush();
  }

  /** Karşı panel yerine geçen hedef: fmdrop olaylarını toplar */
  function fakePane(attrs: Record<string, string> = {}) {
    const el = document.body.appendChild(document.createElement("section"));
    Object.entries({ "data-fm-pane": "diger", "data-fm-side": "local", "data-fm-conn": "c1", "data-fm-accept": "1", ...attrs }).forEach(
      ([k, v]) => el.setAttribute(k, v),
    );
    const got: string[] = [];
    el.addEventListener("fmdrop", (e) => got.push((e as CustomEvent<string>).detail));
    return { el, got };
  }

  afterEach(() => document.querySelectorAll("section[data-fm-pane=diger]").forEach((e) => e.remove()));

  it("eşik aşılmadan sürükleme başlamaz; aşılınca satır seçilir ve karşı panele bırakılır", async () => {
    await remote();
    const target = fakePane();
    await dragRow("a.txt", target.el, { dist: 2 });
    expect(target.got).toEqual([]);
    await dragRow("a.txt", target.el);
    expect(selectedNames()).toEqual(["a.txt"]);
    expect(target.got).toEqual(["remote"]);
  });

  it("çoklu seçim korunur; başka bağlantının, aynı tarafın ya da bırakma kabul etmeyen panelin üstüne bırakılmaz", async () => {
    await remote();
    await fireEvent.click(row("a.txt"));
    await fireEvent.click(row("b.log"), { ctrlKey: true });
    const cases: Record<string, string>[] = [{ "data-fm-conn": "c2" }, { "data-fm-side": "remote" }, { "data-fm-accept": "0" }];
    for (const attrs of cases) {
      const target = fakePane(attrs);
      await dragRow("a.txt", target.el);
      expect(target.got).toEqual([]);
      target.el.remove();
    }
    expect(selectedNames()).toEqual(["a.txt", "b.log"]);
  });

  it("sürüklerken rozet gösterilir, Esc iptal eder", async () => {
    await remote();
    const target = fakePane();
    await dragRow("a.txt", target.el, { release: false });
    expect(screen.getByText("1 öğe")).toBeTruthy();
    await fireEvent.keyDown(window, { key: "Escape" });
    await fireEvent.pointerUp(target.el, { clientX: 40, clientY: 0 });
    await flush();
    expect(screen.queryByText("1 öğe")).toBeNull();
    expect(target.got).toEqual([]);
  });

  it("panel fmdrop olayında yalnızca diğer taraftan gelene ondropfrom çağırır", async () => {
    const ondropfrom = vi.fn();
    await remote({ ondropfrom });
    const region = screen.getByRole("region", { name: "Uzak dosyalar" });
    expect(region.getAttribute("data-fm-accept")).toBe("1");
    region.dispatchEvent(new CustomEvent("fmdrop", { detail: "remote" }));
    expect(ondropfrom).not.toHaveBeenCalled();
    region.dispatchEvent(new CustomEvent("fmdrop", { detail: "local" }));
    expect(ondropfrom).toHaveBeenCalledWith("local");
  });

  it("aynı paneldeki klasöre bırakma taşır; hedefte aynı ad varsa atlar", async () => {
    tree["/home/u/docs"].push(ent("/home/u/docs", "b.log", "file", 1));
    const { ipc } = await remote({}, { sftp_rename: () => null });
    await fireEvent.click(row("a.txt"));
    await fireEvent.click(row("b.log"), { ctrlKey: true });
    await dragRow("a.txt", (row("docs") as HTMLTableRowElement).cells[0]);
    expect(ipc.argsOf("sftp_rename")).toEqual([{ connId: "c1", from: "/home/u/a.txt", to: "/home/u/docs/a.txt" }]);
    expect(toastMessages()).toEqual(["b.log hedef klasörde zaten var; atlandı."]);
  });

  it("klasör kendi üstüne bırakılınca taşınmaz", async () => {
    const { ipc } = await remote({}, { sftp_rename: () => null });
    await dragRow("docs", (row("docs") as HTMLTableRowElement).cells[0]);
    expect(ipc.called("sftp_rename")).toBe(false);
  });

  it("Taşı… menüsü yazılan klasöre taşır; kendi içine taşımayı reddeder", async () => {
    const { ipc } = await remote({}, { sftp_rename: () => null });
    await fireEvent.contextMenu(row("docs"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Taşı…" }));
    const box = within(modal("Taşı")).getByRole("textbox", { name: "Hedef klasör" });
    await fireEvent.input(box, { target: { value: "/home/u/docs/x" } });
    await fireEvent.submit(box.closest("form")!);
    await flush();
    expect(within(modal("Taşı")).getByRole("alert").textContent).toBe("Klasör kendi içine taşınamaz.");
    await fireEvent.input(box, { target: { value: "/home/u/src/" } });
    await fireEvent.submit(box.closest("form")!);
    await flush();
    expect(ipc.argsOf("sftp_rename")).toEqual([{ connId: "c1", from: "/home/u/docs", to: "/home/u/src/docs" }]);
  });

  it("taşıma sırasında bileşen kaldırılırsa döngü durur ve yenileme yapılmaz", async () => {
    let resolveList!: (v: FileEntry[]) => void;
    const { ipc, unmount } = await remote(
      {},
      {
        sftp_list: (a) => {
          if (a.path === "/home/u/docs") return new Promise<FileEntry[]>((r) => (resolveList = r));
          return structuredClone(tree[String(a.path)] ?? []);
        },
        sftp_rename: () => null,
      },
    );
    await fireEvent.click(row("a.txt"));
    const movePromise = dragRow("a.txt", (row("docs") as HTMLTableRowElement).cells[0]);
    await flush();
    unmount();
    resolveList([]);
    await movePromise;
    expect(ipc.called("sftp_rename")).toBe(false);
  });
});

describe("FilePane: kes / kopyala / yapıştır", () => {
  it("uzak: Ctrl+X, başka klasöre gidip Ctrl+V taşır; aynı klasöre yapıştırma bir şey yapmaz", async () => {
    const { ipc } = await remote({}, { sftp_rename: () => null });
    await fireEvent.click(row("a.txt"));
    await key("x", { ctrlKey: true });
    expect(row("a.txt").className).toContain("opacity-60");
    await key("v", { ctrlKey: true });
    await flush();
    expect(ipc.called("sftp_rename")).toBe(false);
    await fireEvent.dblClick(row("docs"));
    await flush();
    await key("v", { ctrlKey: true });
    await flush();
    expect(ipc.argsOf("sftp_rename")).toEqual([{ connId: "c1", from: "/home/u/a.txt", to: "/home/u/docs/a.txt" }]);
    await key("v", { ctrlKey: true });
    await flush();
    expect(ipc.argsOf("sftp_rename")).toHaveLength(1);
  });

  it("uzak SFTP: Ctrl+C / Ctrl+V sunucu içi kopyayı kuyruğa ekler; aynı klasörde yeni ad alır", async () => {
    const { ipc } = await remote({}, { sftp_remote_copy: () => null });
    await fireEvent.click(row("a.txt"));
    await key("c", { ctrlKey: true });
    await key("v", { ctrlKey: true });
    await flush();
    expect(ipc.argsOf("sftp_remote_copy")).toMatchObject([
      { srcConnId: "c1", dstConnId: "c1", srcPath: "/home/u/a.txt", dstPath: "/home/u/a (1).txt" },
    ]);
    transfers.splice(0);
  });

  it("FTP'de Ctrl+C kopyalamaz", async () => {
    const ipc = mockApi({ ftp_home: () => "/home/u", ftp_list: lister(tree) });
    render(FilePane, { side: "remote", connId: "c1", protocol: "ftp" });
    await flush();
    await fireEvent.click(row("a.txt"));
    await key("c", { ctrlKey: true });
    await key("v", { ctrlKey: true });
    await flush();
    expect(ipc.calls.map((c) => c.cmd).filter((c) => c !== "ftp_list" && c !== "ftp_home")).toEqual([]);
  });

  it("yerel: Ctrl+C / Ctrl+V fs_copy ile kopyalar, Ctrl+X / Ctrl+V fs_rename ile taşır", async () => {
    const local: Record<string, FileEntry[]> = {
      "/h": [ent("/h", "d", "dir"), ent("/h", "x.txt", "file")],
      "/h/d": [],
    };
    const ipc = mockApi({ fs_home: () => "/h", fs_list: lister(local), fs_copy: () => {}, fs_rename: () => {} });
    render(FilePane, { side: "local", connId: "c1" });
    await flush();
    await fireEvent.click(row("x.txt"));
    await fireEvent.click(row("d"), { ctrlKey: true });
    await key("c", { ctrlKey: true });
    await key("v", { ctrlKey: true });
    await flush();
    expect(ipc.argsOf("fs_copy")).toEqual([
      { from: "/h/d", to: "/h/d (1)" },
      { from: "/h/x.txt", to: "/h/x (1).txt" },
    ]);
    await fireEvent.dblClick(row("d"));
    await flush();
    await key("v", { ctrlKey: true });
    await flush();
    expect(toastMessages()).toEqual(["Klasör kendi içine taşınamaz."]);
    await fireEvent.click(screen.getByRole("button", { name: "Yukarı" }));
    await flush();
    await fireEvent.click(row("x.txt"));
    await key("x", { ctrlKey: true });
    await fireEvent.dblClick(row("d"));
    await flush();
    await key("v", { ctrlKey: true });
    await flush();
    expect(ipc.argsOf("fs_rename")).toEqual([{ from: "/h/x.txt", to: "/h/d/x.txt" }]);
  });

  it("yerel panelde de klasöre sürükleyip bırakmak taşır", async () => {
    const local: Record<string, FileEntry[]> = { "/h": [ent("/h", "d", "dir"), ent("/h", "x.txt", "file")], "/h/d": [] };
    const ipc = mockApi({ fs_home: () => "/h", fs_list: lister(local), fs_rename: () => {} });
    render(FilePane, { side: "local", connId: "c1" });
    await flush();
    const over = (row("d") as HTMLTableRowElement).cells[0];
    await fireEvent.pointerDown(row("x.txt"), { button: 0, clientX: 0, clientY: 0 });
    await fireEvent.pointerMove(over, { clientX: 40, clientY: 0 });
    await fireEvent.pointerUp(over, { clientX: 40, clientY: 0 });
    await flush();
    expect(ipc.argsOf("fs_rename")).toEqual([{ from: "/h/x.txt", to: "/h/d/x.txt" }]);
  });
});

describe("FilePane: imleç sıkıştırma, dar hata sütunu ve gizli dosya eşitlemesi", () => {
  it("süzgeç listeyi daraltınca cursor ve aria-activedescendant güncellenir; boşalınca kalkar", async () => {
    await remote();
    await fireEvent.click(row("b.log"));
    expect(grid().getAttribute("aria-activedescendant")).toMatch(/-r3$/);

    const filterBox = screen.getByRole("textbox", { name: "Dosya adına göre süz" });
    await fireEvent.input(filterBox, { target: { value: "a.txt" } });
    await flush();
    expect(grid().getAttribute("aria-activedescendant")).toMatch(/-r0$/);

    await fireEvent.input(filterBox, { target: { value: "yok-boyle-dosya" } });
    await flush();
    expect(grid().hasAttribute("aria-activedescendant")).toBe(false);
  });

  it("compact kipinde satır içi hata hücresi colspan=2 kullanır", async () => {
    let fail = false;
    await remote(
      { compact: true },
      {
        sftp_list: (a) => {
          if (fail) throw "yenileme hatası";
          return structuredClone(tree[String(a.path)] ?? []);
        },
      },
    );
    fail = true;
    await fireEvent.click(screen.getByRole("button", { name: "Yenile" }));
    await flush();
    const cell = screen.getByText("yenileme hatası").closest("td")!;
    expect(cell.getAttribute("colspan")).toBe("2");
  });

  it("çift panelde gizli dosya ayarı bir panelde değişince diğeri de hemen güncellenir", async () => {
    localStorage.clear();
    mockApi({
      fs_home: () => "/home/u",
      fs_list: () => structuredClone(tree["/home/u"]),
      sftp_home: () => "/home/u",
      sftp_list: () => structuredClone(tree["/home/u"]),
    });
    render(FilePane, { side: "local", connId: "c1" });
    render(FilePane, { side: "remote", connId: "c1" });
    await flush();
    const buttons = screen.getAllByRole("button", { name: "Gizli dosyaları göster" });
    expect(buttons.map((b) => b.getAttribute("aria-pressed"))).toEqual(["false", "false"]);

    await fireEvent.click(buttons[0]);
    await flush();
    expect(buttons.map((b) => b.getAttribute("aria-pressed"))).toEqual(["true", "true"]);
    expect(screen.getAllByText(".bashrc")).toHaveLength(2);
  });

  it("breadcrumb parçalarına tıklayınca üst dizine gider; Ctrl+L metin kutusunu açar ve blur eski yolu geri yükler", async () => {
    await remote();
    const nav = screen.getByRole("navigation", { name: "Klasör yolu" });
    expect(
      within(nav)
        .getAllByRole("button")
        .map((b) => b.textContent?.trim())
        .filter(Boolean),
    ).toEqual(["/", "home", "u"]);
    expect(within(nav).getByRole("button", { name: "Yolu düzenle" })).toBeTruthy();

    await fireEvent.click(within(nav).getByRole("button", { name: "home" }));
    await flush();
    expect(pathBox().value).toBe("/home");
    expect(names()).toEqual(["u"]);

    // Ctrl+L ile ham yol düzenleme modu açılır
    await fireEvent.keyDown(screen.getByRole("region", { name: "Uzak dosyalar" }), { key: "l", code: "KeyL", ctrlKey: true });
    await flush();
    expect(screen.queryByRole("navigation", { name: "Klasör yolu" })).toBeNull();
    const box = pathBox();
    await fireEvent.input(box, { target: { value: "/edited-not-submitted" } });
    await fireEvent.blur(box);
    await flush();
    expect(pathBox().value).toBe("/home");
    expect(screen.getByRole("navigation", { name: "Klasör yolu" })).toBeTruthy();
  });

  it("Yeni dosya eylemi sftp_write_text ile boş dosya oluşturur ve listeyi yeniler", async () => {
    const { ipc } = await remote(
      {},
      {
        sftp_write_text: (a) => {
          tree["/home/u"].push(ent("/home/u", String(a.path).split("/").pop()!, "file", 0));
        },
      },
    );
    await fireEvent.click(screen.getByRole("button", { name: "Yeni dosya" }));
    expect(modal("Yeni dosya")).toBeTruthy();
    await fireEvent.input(screen.getByRole("textbox", { name: "Ad" }), { target: { value: "notes.txt" } });
    await fireEvent.click(screen.getByRole("button", { name: "Oluştur" }));
    await flush();
    expect(ipc.argsOf("sftp_write_text")).toEqual([{ connId: "c1", path: "/home/u/notes.txt", content: "" }]);
    expect(selectedNames()).toEqual(["notes.txt"]);
  });

  it("süzgeç temizle (×) düğmesi ve Escape tuşu süzgeci temizler", async () => {
    await remote();
    const box = screen.getByRole("textbox", { name: "Dosya adına göre süz" }) as HTMLInputElement;
    expect(screen.queryByRole("button", { name: "Filtreyi temizle" })).toBeNull();
    await fireEvent.input(box, { target: { value: "log" } });
    expect(names()).toEqual(["b.log"]);
    await fireEvent.click(screen.getByRole("button", { name: "Filtreyi temizle" }));
    expect(box.value).toBe("");
    expect(names()).toEqual(["docs", "src", "a.txt", "b.log", "link"]);

    await fireEvent.input(box, { target: { value: "txt" } });
    expect(names()).toEqual(["a.txt"]);
    await fireEvent.keyDown(box, { key: "Escape" });
    expect(box.value).toBe("");
    expect(names()).toEqual(["docs", "src", "a.txt", "b.log", "link"]);
  });

  it("durum çubuğu seçili dosyaların toplam boyutunu gösterir", async () => {
    await remote();
    await fireEvent.click(row("a.txt"));
    await fireEvent.click(row("b.log"), { ctrlKey: true });
    expect(status()).toBe("5 öğe · 2 seçili · 400 B");
  });
});
