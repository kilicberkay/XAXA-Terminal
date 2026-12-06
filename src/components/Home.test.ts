import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, expectAccessibleNames, flush, mockApi } from "./test-utils";

// jsdom matchMedia sağlamıyor; settings.svelte modül yüklenirken çağırıyor
vi.hoisted(() => {
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
});

import type { Profile } from "../lib/api";
import { app } from "../lib/app.svelte";
import Home from "./Home.svelte";

const prof = (id: string, name: string, host: string): Profile => ({
  id,
  name,
  group: null,
  host,
  port: 22,
  username: "root",
  auth: "password",
  keyPath: null,
  jumpProfileId: null,
  hasSecret: false,
});

let ipc: ReturnType<typeof mockApi>;

beforeEach(() => {
  localStorage.clear();
  ipc = mockApi({ ssh_connect: () => new Promise(() => {}) });
  Object.assign(app, {
    profiles: [prof("a", "alfa", "a.example"), prof("b", "beta", "b.example"), prof("c", "gama", "c.example")],
    tabs: [],
    order: [],
    activeId: null,
    connections: {},
    recent: [],
    editor: null,
  });
});

afterEach(() => clearMocks());

const recentSection = () => screen.getByRole("region", { name: "Son kullanılanlar" });

describe("Home", () => {
  it("Yerel terminal kartı varsayılan kabukla yerel sekme açar", async () => {
    render(Home);
    await fireEvent.click(screen.getByRole("button", { name: /^Yerel terminal/ }));
    expect(app.tabs.map((t) => [t.kind, t.title, t.shell])).toEqual([["local", "Yerel terminal", null]]);
    expect(app.activeId).toBe(app.tabs[0].id);
  });

  it("Yeni SSH oturumu kartı boş profil düzenleyicisini açar", async () => {
    render(Home);
    await fireEvent.click(screen.getByRole("button", { name: /^Yeni SSH oturumu/ }));
    expect(app.editor).toEqual({ profile: null });
  });

  it("Port yönlendirme kartı tek bir yönlendirme sekmesi açar, tekrar tıklayınca ona geçer", async () => {
    render(Home);
    const btn = screen.getByRole("button", { name: /^Port yönlendirme/ });
    await fireEvent.click(btn);
    app.activeId = null;
    await fireEvent.click(btn);
    expect(app.tabs.map((t) => [t.kind, t.title])).toEqual([["forwards", "Port yönlendirme"]]);
    expect(app.activeId).toBe(app.tabs[0].id);
  });

  it("son kullanılan yoksa boş durum gösterir", () => {
    render(Home);
    expect(within(recentSection()).getByText("Henüz bağlanılan oturum yok.")).toBeTruthy();
    expect(within(recentSection()).queryAllByRole("button")).toHaveLength(0);
  });

  it("son kullanılanları kayıt sırasıyla listeler, silinmiş profilleri atlar", () => {
    app.recent = ["c", "silinmis", "a"];
    render(Home);
    const items = within(recentSection()).getAllByRole("button");
    expect(items.map((b) => b.textContent?.replace(/\s+/g, " ").trim())).toEqual([
      "gama root@c.example",
      "alfa root@a.example",
    ]);
  });

  it("son kullanılana tıklamak SSH bağlantısı açar ve onu başa taşır", async () => {
    app.recent = ["c", "a"];
    render(Home);
    await fireEvent.click(within(recentSection()).getByRole("button", { name: /alfa/ }));
    await flush();
    expect(app.tabs.map((t) => [t.kind, t.title])).toEqual([["ssh", "alfa"]]);
    expect(ipc.argsOf("ssh_connect")[0].req).toMatchObject({ host: "a.example", profileId: "a" });
    expect(app.recent).toEqual(["a", "c"]);
    const names = within(recentSection())
      .getAllByRole("button")
      .map((b) => b.textContent?.trim().split(/\s/)[0]);
    expect(names).toEqual(["alfa", "gama"]);
  });

  it("kısayol listesini gösterir", () => {
    render(Home);
    const keys = within(screen.getByRole("region", { name: "Kısayollar" }));
    expect(keys.getByText("Ctrl+K / Ctrl+Shift+P")).toBeTruthy();
    expect(keys.getByText("Ctrl+Shift+T")).toBeTruthy();
    expect(keys.getByText("Yeni yerel terminal")).toBeTruthy();
    expect(keys.getByText("Ctrl+Shift+Tab")).toBeTruthy();
    expect(keys.getByText("Ctrl+Shift+B")).toBeTruthy();
    expect(keys.getByText("Ctrl+Shift+L")).toBeTruthy();
    expect(keys.getAllByRole("definition")).toHaveLength(8);
  });

  it("hiç profil yokken yeni SSH ve ~/.ssh/config içe aktarma düğmelerini gösterir", async () => {
    mockApi({ ssh_config_hosts: () => [] });
    app.profiles = [];
    render(Home);
    const sec = recentSection();
    await fireEvent.click(within(sec).getByRole("button", { name: "Yeni SSH oturumu" }));
    expect(app.editor).toEqual({ profile: null });
    await fireEvent.click(within(sec).getByRole("button", { name: "~/.ssh/config'den içe aktar" }));
    await flush();
    expect(screen.getByRole("dialog", { name: "~/.ssh/config içe aktar" })).toBeTruthy();
  });

  it("son kullanılan kartında varsayılan olmayan portu gösterir", () => {
    app.profiles = [{ ...prof("a", "alfa", "2001:db8::1"), port: 2222 }, prof("b", "beta", "b.example")];
    app.recent = ["a", "b"];
    render(Home);
    const items = within(recentSection()).getAllByRole("button");
    expect(items.map((b) => b.textContent?.replace(/\s+/g, " ").trim())).toEqual([
      "alfa root@[2001:db8::1]:2222",
      "beta root@b.example",
    ]);
  });

  it("tüm denetimlerin erişilebilir adı var (boş ve dolu son kullanılanlar)", () => {
    const { container, unmount } = render(Home);
    expectAccessibleNames(container);
    unmount();
    app.recent = ["a", "b"];
    expectAccessibleNames(render(Home).container);
  });
});
