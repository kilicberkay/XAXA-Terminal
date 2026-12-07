import { fireEvent, render } from "@testing-library/svelte";
import { ask } from "@tauri-apps/plugin-dialog";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Profile } from "../lib/api";
import { app, openLocal, paneActions } from "../lib/app.svelte";
import { settings } from "../lib/settings.svelte";
import CommandPalette from "./CommandPalette.svelte";
import { clearMocks, expectAccessibleNames, flush, isModal, mockApi } from "./test-utils";

vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn(), save: vi.fn(), open: vi.fn() }));

const profile = (id: string, name: string, host: string): Profile => ({
  id,
  name,
  group: null,
  host,
  port: 22,
  username: "deploy",
  auth: "password",
  keyPath: null,
  hasSecret: false,
  jumpProfileId: null,
  color: null,
  favorite: false,
  startupCommand: null,
  tunnels: [],
});

beforeEach(() => {
  clearMocks();
  mockApi({
    ssh_connect: () => ({ status: "connected", connId: "c-1" }),
    term_write: () => null,
    vault_lock: () => null,
  });
  app.tabs.splice(0);
  app.order.splice(0);
  app.activeId = null;
  app.profiles = [profile("p1", "Prod Web", "192.0.2.1"), profile("p2", "Staging DB", "192.0.2.2")];
  app.snippets = [{ id: "s1", name: "Disk Kullanımı", command: "df -h", execute: true }];
  app.multiExec = false;
  app.settingsOpen = false;
  app.editor = null;
});

describe("CommandPalette", () => {
  it("açılınca modal combobox ve erişilebilir adları kurar", async () => {
    const { container, getByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const dialog = container.querySelector("dialog") as HTMLDialogElement;
    expect(isModal(dialog)).toBe(true);
    expectAccessibleNames(container);
    const input = getByRole("combobox") as HTMLInputElement;
    expect(input.getAttribute("aria-activedescendant")).toBe("palette-item-0");
  });

  it("fuzzy arama, sıralama ve eşleşme yok durumunu yönetir", async () => {
    const { getByRole, queryByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const input = getByRole("combobox") as HTMLInputElement;

    await fireEvent.input(input, { target: { value: "prod" } });
    await flush();
    const first = getByRole("option", { selected: true });
    expect(first.textContent).toContain("Prod Web");

    await fireEvent.input(input, { target: { value: "eslesmeyen-sorgu-xyz" } });
    await flush();
    expect(queryByRole("option")).toBeNull();
    expect(input.getAttribute("aria-activedescendant")).toBeNull();
  });

  it("klavye yön tuşları (ArrowDown/ArrowUp/Home/End) ile seçenekler arasında dolaşır", async () => {
    const { getByRole, getAllByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const input = getByRole("combobox");
    const options = getAllByRole("option");
    expect(options.length).toBeGreaterThan(3);

    await fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBe("palette-item-1");

    await fireEvent.keyDown(input, { key: "End" });
    expect(input.getAttribute("aria-activedescendant")).toBe(`palette-item-${options.length - 1}`);

    await fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBe("palette-item-0");

    await fireEvent.keyDown(input, { key: "Home" });
    expect(input.getAttribute("aria-activedescendant")).toBe("palette-item-0");
  });

  it("Enter ile açık sekmeye geçer", async () => {
    openLocal(null);
    const firstId = app.activeId;
    app.tabs[0].title = "Birinci sekme";
    openLocal(null);
    expect(app.activeId).not.toBe(firstId);

    const { getByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const input = getByRole("combobox");
    await fireEvent.input(input, { target: { value: "Birinci sekme" } });
    await flush();
    await fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(app.activeId).toBe(firstId);
  });

  it("profil üzerinde Enter SSH bağlantısı kurar", async () => {
    const api = mockApi({ ssh_connect: () => ({ status: "connected", connId: "c-1" }) });
    const { getByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const input = getByRole("combobox");
    await fireEvent.input(input, { target: { value: "Prod Web" } });
    await flush();
    await fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(app.tabs.some((tab) => tab.kind === "ssh" && tab.title.includes("Prod Web"))).toBe(true);
    expect(api.called("ssh_connect")).toBe(true);
  });

  it("parça üzerinde Enter komutu odaklı terminale çalıştırarak yazar", async () => {
    const api = mockApi({ term_write: () => null });
    openLocal(null);
    app.tabs[0].panes[0].termId = "t1";
    const { getByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const input = getByRole("combobox");
    await fireEvent.input(input, { target: { value: "Disk Kullanımı" } });
    await flush();
    await fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(api.argsOf("term_write")).toEqual([{ termId: "t1", data: "df -h\r" }]);
  });

  it("Çoklu komut aksiyonu Enter ile çalışır ve modal dışı aksiyonda odağı geri yükler", async () => {
    const btn = document.createElement("button");
    document.body.appendChild(btn);
    btn.focus();

    const { getByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const input = getByRole("combobox");

    await fireEvent.input(input, { target: { value: "Çoklu komut" } });
    await flush();
    await fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(app.multiExec).toBe(true);
    expect(document.activeElement).toBe(btn);
    btn.remove();
  });

  it("Escape ile kapanır ve önceki odağı geri yükler", async () => {
    const btn = document.createElement("button");
    document.body.appendChild(btn);
    btn.focus();

    const { container, getByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const dialog = container.querySelector("dialog") as HTMLDialogElement;
    expect(dialog.open).toBe(true);

    await fireEvent.keyDown(getByRole("combobox"), { key: "Escape" });
    await flush();
    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(btn);
    btn.remove();
  });

  it("Sekmeyi kapat canlı sekmede kapatma onayını sorar; reddedilirse sekme kalır", async () => {
    settings.confirmCloseTab = true;
    vi.mocked(ask).mockResolvedValue(false);
    openLocal(null);
    app.tabs[0].panes[0].termId = "t1";
    const { getByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const input = getByRole("combobox");
    await fireEvent.input(input, { target: { value: "Kapat" } });
    await flush();
    await fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(ask).toHaveBeenCalledOnce();
    expect(app.tabs).toHaveLength(1);
    settings.confirmCloseTab = false;
  });

  it("terminal eylemleri: ara, temizle, sıfırla, yazı boyutu, yeniden adlandır, böl, bölmeyi kapat", async () => {
    openLocal(null);
    const tab = app.tabs[0];
    const pane = tab.panes[0];
    const calls: string[] = [];
    paneActions.set(pane.id, { clear: () => calls.push("clear"), reset: () => calls.push("reset") });
    settings.fontSize = 13;
    const run = async (label: string) => {
      const { getByRole, unmount } = render(CommandPalette, { props: { open: true } });
      await flush();
      const input = getByRole("combobox");
      await fireEvent.input(input, { target: { value: label } });
      await flush();
      expect(getByRole("option", { selected: true }).textContent).toContain(label);
      await fireEvent.keyDown(input, { key: "Enter" });
      await flush();
      unmount();
    };
    try {
      await run("Terminalde ara");
      expect(pane.searchSeq).toBe(1);
      await run("Terminali temizle");
      await run("Terminali sıfırla");
      expect(calls).toEqual(["clear", "reset"]);
      await run("Yazı boyutunu büyüt");
      expect(settings.fontSize).toBe(14);
      await run("Yazı boyutunu sıfırla");
      expect(settings.fontSize).toBe(13);
      await run("Sekmeyi yeniden adlandır");
      expect(app.renameId).toBe(tab.id);
      app.renameId = null;
      await run("Alt alta böl");
      expect(tab.panes).toHaveLength(2);
      expect(tab.layout).toEqual({ cols: 1, rows: 2 });
      await run("Bölmeyi kapat");
      expect(tab.panes).toHaveLength(1);
    } finally {
      paneActions.delete(pane.id);
    }
  });

  it("profil üzerinde Shift+Enter SFTP sekmesi açar", async () => {
    const { getByRole } = render(CommandPalette, { props: { open: true } });
    await flush();
    const input = getByRole("combobox");
    await fireEvent.input(input, { target: { value: "Staging DB" } });
    await flush();
    await fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    await flush();
    expect(app.tabs.some((tab) => tab.kind === "sftp" && tab.title.includes("Staging DB"))).toBe(true);
    vi.restoreAllMocks();
  });
});
