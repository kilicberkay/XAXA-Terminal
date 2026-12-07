import { fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileEntry } from "../../lib/api";
import { toasts } from "../../lib/toast.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi } from "../test-utils";
import ChmodDialog from "./ChmodDialog.svelte";

const entry = (name: string, perms: number | null): FileEntry => ({
  name,
  path: `/srv/${name}`,
  kind: "file",
  size: 1,
  mtime: null,
  perms,
});

const octal = () => screen.getByLabelText("Sekizlik (octal)") as HTMLInputElement;
const box = (name: string) => screen.getByRole("checkbox", { name }) as HTMLInputElement;
const applyBtn = () => screen.getByRole("button", { name: "Uygula" }) as HTMLButtonElement;
const checkedBoxes = () =>
  (screen.getAllByRole("checkbox") as HTMLInputElement[]).filter((c) => c.checked).map((c) => c.getAttribute("aria-label"));

function setup(entries: FileEntry[], handlers = {}) {
  const ipc = mockApi(handlers);
  const ondone = vi.fn();
  const r = render(ChmodDialog, { open: true, connId: "c1", entries, ondone });
  return { ...r, ipc, ondone };
}

afterEach(() => {
  clearMocks();
  toasts.splice(0);
});

describe("ChmodDialog", () => {
  it("ilk öğenin izinleriyle açılır: sekizlik değer ve kutular eşleşir", () => {
    setup([entry("a.sh", 0o755)]);
    expect(screen.getByRole("dialog", { name: "İzinler" })).toBeTruthy();
    expect(screen.getByText("/srv/a.sh")).toBeTruthy();
    expect(octal().value).toBe("755");
    expect(checkedBoxes()).toEqual([
      "Sahip: Okuma",
      "Sahip: Yazma",
      "Sahip: Çalıştırma",
      "Grup: Okuma",
      "Grup: Çalıştırma",
      "Diğer: Okuma",
      "Diğer: Çalıştırma",
    ]);
    expectAccessibleNames(document.body);
  });

  it("izin bilinmiyorsa 644 varsayılır", () => {
    setup([entry("a", null)]);
    expect(octal().value).toBe("644");
  });

  it("kutu değişince sekizlik değer güncellenir", async () => {
    setup([entry("a", 0o755)]);
    await fireEvent.click(box("Diğer: Çalıştırma"));
    expect(octal().value).toBe("754");
    await fireEvent.click(box("Grup: Yazma"));
    expect(octal().value).toBe("774");
  });

  it("sekizlik değer değişince kutular güncellenir", async () => {
    setup([entry("a", 0o755)]);
    await fireEvent.input(octal(), { target: { value: "640" } });
    expect(checkedBoxes()).toEqual(["Sahip: Okuma", "Sahip: Yazma", "Grup: Okuma"]);
  });

  it("setuid/setgid/sticky bitleri 4 hane olarak korunur", async () => {
    setup([entry("a", 0o4755)]);
    expect(octal().value).toBe("4755");
    await fireEvent.click(box("Diğer: Okuma"));
    expect(octal().value).toBe("4751");
  });

  it.each(["89", "75", "77777", "abc", ""])("geçersiz sekizlik (%j): hata gösterilir, Uygula devre dışı, kutular değişmez", async (v) => {
    const { ipc } = setup([entry("a", 0o755)]);
    await fireEvent.input(octal(), { target: { value: v } });
    expect(screen.getByRole("alert").textContent).toContain("3 veya 4 haneli sekizlik değer girin");
    expect(octal().getAttribute("aria-invalid")).toBe("true");
    expect(applyBtn().disabled).toBe(true);
    expect(box("Sahip: Çalıştırma").checked).toBe(true);
    await fireEvent.submit(document.getElementById("chmod-form")!);
    await flush();
    expect(ipc.called("sftp_chmod")).toBe(false);
  });

  it("Uygula her öğe için sftp_chmod'u sayısal modla çağırır, kapanır ve ondone çağrılır", async () => {
    const { ipc, ondone } = setup([entry("a", 0o755), entry("b", 0o600)]);
    expect(screen.getByText("2 öğe")).toBeTruthy();
    await fireEvent.input(octal(), { target: { value: "0640" } });
    await fireEvent.click(applyBtn());
    await flush();
    expect(ipc.argsOf("sftp_chmod")).toEqual([
      { connId: "c1", path: "/srv/a", mode: 0o640 },
      { connId: "c1", path: "/srv/b", mode: 0o640 },
    ]);
    expect(ondone).toHaveBeenCalledTimes(1);
    expect((document.querySelector("dialog") as HTMLDialogElement).open).toBe(false);
  });

  it("bir öğede hata olursa diğerleri yine uygulanır ve hata bildirilir", async () => {
    const { ipc, ondone } = setup([entry("a", 0o755), entry("b", 0o600)], {
      sftp_chmod: ({ path }: Record<string, unknown>) => {
        if (path === "/srv/a") throw "izin yok";
      },
    });
    await fireEvent.click(applyBtn());
    await flush();
    expect(ipc.argsOf("sftp_chmod").map((a) => a.path)).toEqual(["/srv/a", "/srv/b"]);
    expect(toasts.map((t) => t.message)).toEqual(["a: izin yok"]);
    expect(ondone).toHaveBeenCalledTimes(1);
  });

  it("Vazgeç çağrı yapmadan kapatır", async () => {
    const { ipc, ondone } = setup([entry("a", 0o755)]);
    await fireEvent.click(screen.getByRole("button", { name: "Vazgeç" }));
    await tick();
    expect((document.querySelector("dialog") as HTMLDialogElement).open).toBe(false);
    expect(ipc.called("sftp_chmod")).toBe(false);
    expect(ondone).not.toHaveBeenCalled();
  });

  it("Uygula modalı hemen kapatır ve sftp_chmod arka planda tamamlanınca ondone çağrılır", async () => {
    let finish!: () => void;
    const { ondone } = setup([entry("a", 0o755)], {
      sftp_chmod: () => new Promise<void>((r) => { finish = r; }),
    });
    await fireEvent.click(applyBtn());
    await flush();
    expect((document.querySelector("dialog") as HTMLDialogElement).open).toBe(false);
    expect(ondone).not.toHaveBeenCalled();
    finish();
    await flush();
    expect(ondone).toHaveBeenCalledTimes(1);
  });

  it("FTP: ftp_chmod çağrılır, özyinelemeli seçenek yok; desteklenmiyorsa anlaşılır hata", async () => {
    const ipc = mockApi({ ftp_chmod: () => Promise.reject("err.ftp.chmodUnsupported") });
    const dir: FileEntry = { ...entry("d", 0o755), kind: "dir" };
    render(ChmodDialog, { open: true, connId: "f1", ftp: true, entries: [dir], ondone: vi.fn() });
    expect(screen.queryByText(/özyinelemeli/)).toBeNull();
    await fireEvent.click(applyBtn());
    await flush();
    expect(ipc.argsOf("ftp_chmod")).toEqual([{ connId: "f1", path: "/srv/d", mode: 0o755 }]);
    expect(ipc.called("sftp_chmod")).toBe(false);
    expect(toasts.at(-1)?.message).toMatch(/^d: .*SITE CHMOD/);
  });
});
