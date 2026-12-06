import { fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toasts } from "../../lib/toast.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi, type Handler } from "../test-utils";
import TextEditor from "./TextEditor.svelte";

const PATH = "/etc/app.conf";
const dialog = () => document.querySelector("dialog") as HTMLDialogElement;
const area = () => screen.getByLabelText("Dosya içeriği") as HTMLTextAreaElement;
const saveBtn = () => screen.getByRole("button", { name: /^Kaydet$/ }) as HTMLButtonElement;
const dirtyMark = () => screen.queryByLabelText("kaydedilmemiş");

async function setup(handlers: Record<string, Handler> = {}) {
  const ipc = mockApi({ sftp_read_text: () => "a=1\nb=2", ...handlers });
  const onsaved = vi.fn();
  const r = render(TextEditor, { open: true, connId: "c1", path: PATH, onsaved });
  await flush();
  return { ...r, ipc, onsaved };
}

async function edit(v: string) {
  await fireEvent.input(area(), { target: { value: v } });
}

afterEach(() => {
  clearMocks();
  toasts.splice(0);
});

describe("TextEditor", () => {
  it("açılınca sftp_read_text ile içeriği yükler; temizken Kaydet devre dışı", async () => {
    const { ipc } = await setup();
    expect(dialog().open).toBe(true);
    expect(screen.getByRole("dialog", { name: `Düzenle: ${PATH}` })).toBe(dialog());
    expect(ipc.argsOf("sftp_read_text")).toEqual([{ connId: "c1", path: PATH }]);
    expect(area().value).toBe("a=1\nb=2");
    expect(screen.getByText("2 satır · 7 karakter")).toBeTruthy();
    expect(saveBtn().disabled).toBe(true);
    expect(dirtyMark()).toBeNull();
    expectAccessibleNames(document.body);
  });

  it("yüklenirken içerik devre dışı ve 'Yükleniyor…' görünür", async () => {
    let resolve!: (v: string) => void;
    mockApi({ sftp_read_text: () => new Promise<string>((r) => (resolve = r)) });
    render(TextEditor, { open: true, connId: "c1", path: PATH });
    await flush();
    expect(screen.getByText("Yükleniyor…")).toBeTruthy();
    expect(area().disabled).toBe(true);
    resolve("x");
    await flush();
    expect(screen.queryByText("Yükleniyor…")).toBeNull();
    expect(area().disabled).toBe(false);
  });

  it("yükleme hatasında hata bildirilir ve düzenleyici kapanır", async () => {
    await setup({
      sftp_read_text: () => {
        throw "ikili dosya";
      },
    });
    expect(toasts.map((t) => t.message)).toEqual(["ikili dosya"]);
    expect(dialog().open).toBe(false);
  });

  it("düzenleme kaydedilmemiş işaretini gösterir; eski haline dönünce kalkar", async () => {
    await setup();
    await edit("a=3\nb=2");
    expect(dirtyMark()).toBeTruthy();
    expect(screen.getByText("Değiştirildi")).toBeTruthy();
    expect(saveBtn().disabled).toBe(false);
    await edit("a=1\nb=2");
    expect(dirtyMark()).toBeNull();
  });

  it("Kaydet düğmesi sftp_write_text'i içerikle çağırır, temiz duruma döner ve onsaved çağrılır", async () => {
    const { ipc, onsaved } = await setup();
    await edit("yeni");
    await fireEvent.click(saveBtn());
    await flush();
    expect(ipc.argsOf("sftp_write_text")).toEqual([{ connId: "c1", path: PATH, content: "yeni", expectedBaseline: "a=1\nb=2" }]);
    expect(dirtyMark()).toBeNull();
    expect(screen.getByText("Kaydedildi", { selector: "span" })).toBeTruthy();
    expect(onsaved).toHaveBeenCalledTimes(1);
    expect(dialog().open).toBe(true);
  });

  it.each([{ ctrlKey: true }, { metaKey: true }])("Ctrl/Cmd+S kaydeder (%o)", async (mod) => {
    const { ipc } = await setup();
    await edit("x");
    const ev = new KeyboardEvent("keydown", { key: "s", bubbles: true, cancelable: true, ...mod });
    area().dispatchEvent(ev);
    await flush();
    expect(ev.defaultPrevented).toBe(true);
    expect(ipc.argsOf("sftp_write_text")).toEqual([{ connId: "c1", path: PATH, content: "x", expectedBaseline: "a=1\nb=2" }]);
  });

  it("kaydetme hatasında değişiklik korunur, hata bildirilir, onsaved çağrılmaz", async () => {
    const { onsaved } = await setup({
      sftp_write_text: () => {
        throw "disk dolu";
      },
    });
    await edit("x");
    await fireEvent.click(saveBtn());
    await flush();
    expect(toasts.map((t) => t.message)).toEqual(["disk dolu"]);
    expect(dirtyMark()).toBeTruthy();
    expect(onsaved).not.toHaveBeenCalled();
  });

  it("temizken Kapat doğrudan kapatır", async () => {
    await setup();
    await fireEvent.click(screen.getByRole("button", { name: "Kapat" }));
    await tick();
    expect(dialog().open).toBe(false);
  });

  it("kirliyken Kapat onay ister; Vazgeç açık tutar ve değişikliği korur", async () => {
    const { ipc } = await setup();
    await edit("x");
    await fireEvent.click(screen.getByRole("button", { name: "Kapat" }));
    expect(screen.getByRole("alert").textContent).toContain("Kaydedilmemiş değişiklikler var.");
    expect(dialog().open).toBe(true);
    await fireEvent.click(screen.getByRole("button", { name: "Vazgeç" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(dialog().open).toBe(true);
    expect(area().value).toBe("x");
    expect(ipc.called("sftp_write_text")).toBe(false);
  });

  it("kirliyken Esc de onay ister; 'Kaydetmeden kapat' kaydetmeden kapatır", async () => {
    const { ipc } = await setup();
    await edit("x");
    await fireEvent.keyDown(area(), { key: "Escape" });
    await tick();
    expect(dialog().open).toBe(true);
    expect(screen.getByRole("alert")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Kaydetmeden kapat" }));
    await tick();
    expect(dialog().open).toBe(false);
    expect(ipc.called("sftp_write_text")).toBe(false);
  });

  it("'Kaydet ve kapat' kaydeder ve kapatır; kaydetme başarısızsa açık kalır", async () => {
    let fail = true;
    const { ipc } = await setup({
      sftp_write_text: () => {
        if (fail) throw "hata";
      },
    });
    await edit("x");
    await fireEvent.click(screen.getByRole("button", { name: "Kapat" }));
    await fireEvent.click(screen.getByRole("button", { name: "Kaydet ve kapat" }));
    await flush();
    expect(dialog().open).toBe(true);
    fail = false;
    await fireEvent.click(screen.getByRole("button", { name: "Kaydet ve kapat" }));
    await flush();
    expect(dialog().open).toBe(false);
    expect(ipc.argsOf("sftp_write_text")).toHaveLength(2);
  });

  it("yeniden açılınca içerik baştan yüklenir ve onay çubuğu sıfırlanır", async () => {
    const { ipc, rerender } = await setup();
    await edit("x");
    await fireEvent.click(screen.getByRole("button", { name: "Kapat" }));
    await fireEvent.click(screen.getByRole("button", { name: "Kaydetmeden kapat" }));
    await rerender({ open: true });
    await flush();
    expect(ipc.argsOf("sftp_read_text")).toHaveLength(2);
    expect(area().value).toBe("a=1\nb=2");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("eski dosyanın geç dönen yanıtı veya hatası yeni açılan dosyayı ezmez ya da kapatmaz", async () => {
    let resolveFirst!: (v: string) => void;
    let rejectSecond!: (e: unknown) => void;
    let call = 0;
    mockApi({
      sftp_read_text: () => {
        call++;
        if (call === 1) return new Promise<string>((r) => (resolveFirst = r));
        if (call === 2) return Promise.resolve("ikinci içerik");
        return new Promise<string>((_, rej) => (rejectSecond = rej));
      },
    });
    const { rerender } = render(TextEditor, { open: true, connId: "c1", path: "/a.txt" });
    await flush();
    await rerender({ open: false });
    await flush();
    await rerender({ open: true, path: "/b.txt" });
    await flush();
    expect(area().value).toBe("ikinci içerik");

    // İlk dosyanın geç yanıtı ikinciyi ezmemeli
    resolveFirst("eski içerik");
    await flush();
    expect(area().value).toBe("ikinci içerik");
    expect(dialog().open).toBe(true);

    // Üçüncü dosya açılıp kapatıldıktan sonra geç gelen hata yeni açılanı kapatmamalı
    await rerender({ open: false });
    await flush();
    await rerender({ open: true, path: "/c.txt" });
    await flush();
    await rerender({ open: false });
    await flush();
    rejectSecond("geç hata");
    await flush();
    expect(toasts).toHaveLength(0);
  });

  it("Ctrl+S temizken kaydetmez, code='KeyS' ile çalışır ve onay çubuğunu sıfırlar", async () => {
    const { ipc } = await setup();
    // Temizken Ctrl+S çağrı yapmamalı
    const cleanEv = new KeyboardEvent("keydown", { key: "s", code: "KeyS", ctrlKey: true, bubbles: true, cancelable: true });
    area().dispatchEvent(cleanEv);
    await flush();
    expect(cleanEv.defaultPrevented).toBe(true);
    expect(ipc.called("sftp_write_text")).toBe(false);

    // Kirli + onay çubuğu açıkken farklı klavye düzenindeki key + code='KeyS' kaydeder ve onay çubuğunu kapatır
    await edit("yeni");
    await fireEvent.click(screen.getByRole("button", { name: "Kapat" }));
    expect(screen.getByRole("alert")).toBeTruthy();
    const saveEv = new KeyboardEvent("keydown", { key: "ş", code: "KeyS", ctrlKey: true, bubbles: true, cancelable: true });
    area().dispatchEvent(saveEv);
    await flush();
    expect(ipc.argsOf("sftp_write_text")).toEqual([{ connId: "c1", path: PATH, content: "yeni", expectedBaseline: "a=1\nb=2" }]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("Tab tuşu odak kaçırmadan 2 boşluk ekler", async () => {
    await setup();
    const el = area();
    el.setSelectionRange(0, 0);
    const ev = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    el.dispatchEvent(ev);
    await flush();
    expect(ev.defaultPrevented).toBe(true);
    expect(el.value).toBe("  a=1\nb=2");
    expect(el.selectionStart).toBe(2);
    expect(el.selectionEnd).toBe(2);
  });

  it("imleç konumu (Ln, Col) ve sözcük kaydırma (Wrap) düğmesi çalışır", async () => {
    await setup();
    expect(screen.getByText("Satır 1, Sütun 1")).toBeTruthy();
    const el = area();
    el.setSelectionRange(6, 6);
    await fireEvent.keyUp(el);
    expect(screen.getByText("Satır 2, Sütun 3")).toBeTruthy();

    const wrapBtn = screen.getByRole("button", { name: "Satır kaydır" });
    expect(wrapBtn.getAttribute("aria-pressed")).toBe("false");
    expect(el.getAttribute("wrap")).toBe("off");
    await fireEvent.click(wrapBtn);
    expect(wrapBtn.getAttribute("aria-pressed")).toBe("true");
    expect(el.getAttribute("wrap")).toBe("soft");
  });

  it("Ctrl+F arama çubuğunu açar, eşleşmeleri sayar, ileri/geri gider ve Esc ile kapanır", async () => {
    await setup({ sftp_read_text: () => "foo bar\nFOO baz\nfoo" });
    const ev = new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true, cancelable: true });
    area().dispatchEvent(ev);
    await flush();
    expect(ev.defaultPrevented).toBe(true);

    const input = screen.getByRole("textbox", { name: "Dosyada ara" }) as HTMLInputElement;
    await fireEvent.input(input, { target: { value: "foo" } });
    expect(screen.getByText("1 / 3")).toBeTruthy();

    await fireEvent.click(screen.getByRole("button", { name: "Sonraki eşleşme" }));
    expect(screen.getByText("2 / 3")).toBeTruthy();
    expect(area().selectionStart).toBe(8);
    expect(area().selectionEnd).toBe(11);

    await fireEvent.click(screen.getByRole("button", { name: "Önceki eşleşme" }));
    expect(screen.getByText("1 / 3")).toBeTruthy();
    expect(area().selectionStart).toBe(0);
    expect(area().selectionEnd).toBe(3);

    await fireEvent.keyDown(input, { key: "Escape" });
    await flush();
    expect(screen.queryByRole("textbox", { name: "Dosyada ara" })).toBeNull();
    expect(dialog().open).toBe(true);
  });

  it("etkin eşleşme ayrı katmanda işaretlenir ve textarea eşleşmeye kaydırılır", async () => {
    await setup({ sftp_read_text: () => "foo bar\nFOO baz\nfoo" });
    const offsetTop = vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockReturnValue(500);
    Object.defineProperty(area(), "clientHeight", { configurable: true, value: 200 });
    area().dispatchEvent(new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true }));
    await flush();
    const input = screen.getByRole("textbox", { name: "Dosyada ara" }) as HTMLInputElement;
    await fireEvent.input(input, { target: { value: "foo" } });
    await fireEvent.click(screen.getByRole("button", { name: "Sonraki eşleşme" }));
    await flush();
    const mark = document.querySelector("mark")!;
    expect(mark.textContent).toBe("FOO");
    expect(mark.parentElement?.textContent).toBe("foo bar\nFOO baz");
    expect(area().scrollTop).toBe(400);
    offsetTop.mockRestore();

    await fireEvent.keyDown(input, { key: "Escape" });
    await flush();
    expect(document.querySelector("mark")).toBeNull();
  });

  it("kaydedilmemiş • işareti truncate kapsayıcısının dışındadır", async () => {
    await setup();
    await edit("changed");
    const mark = dirtyMark()!;
    expect(mark.classList.contains("truncate")).toBe(false);
    expect(mark.parentElement?.querySelector(".truncate")?.contains(mark)).toBe(false);
  });

  it("ikili veya büyük dosya hatasında pencere açık kalır ve kurtarma düğmeleri gösterilir", async () => {
    const onOpenExternal = vi.fn();
    const onDownload = vi.fn();
    mockApi({
      sftp_read_text: () => {
        throw "err.sftp.notText";
      },
    });
    render(TextEditor, { open: true, connId: "c1", path: PATH, onOpenExternal, onDownload });
    await flush();
    expect(dialog().open).toBe(true);
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.queryByLabelText("Dosya içeriği")).toBeNull();
    expect(screen.getByRole("button", { name: "Harici editörde aç" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "İndir" })).toBeTruthy();

    await fireEvent.click(screen.getByRole("button", { name: "Harici editörde aç" }));
    await flush();
    expect(onOpenExternal).toHaveBeenCalledOnce();
    expect(dialog().open).toBe(false);
  });

  it.each(['err.sftp.tooBig|{"max":5}', "err.sftp.notTextX"])("parametreli anahtar kurtarılabilir, benzer ad değil: %s", async (err) => {
    mockApi({
      sftp_read_text: () => {
        throw err;
      },
    });
    render(TextEditor, { open: true, connId: "c1", path: PATH });
    await flush();
    // Kurtarılabilir hata pencereyi açık bırakır; diğerleri bildirimle kapatır
    expect(dialog().open).toBe(err.startsWith("err.sftp.tooBig"));
  });
});
